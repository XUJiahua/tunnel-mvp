package control

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"reflect"
	"time"

	"github.com/XUJiahua/tunnel-mvp/internal/diagnostics"
	"github.com/XUJiahua/tunnel-mvp/internal/state"
)

type agentProbeKey struct{}
type agentPin struct {
	Site, ID string
	Local    *agentConnection
	Route    state.ClusterRoute
}

func (s *Server) pinAgent(ctx context.Context, site, id string) (*agentPin, error) {
	pin := &agentPin{Site: site, ID: id}
	if s.cluster != nil {
		view, err := s.cluster.repo.ClusterRoutes(ctx, site)
		if err != nil {
			return nil, err
		}
		for _, route := range view.Routes {
			if route.Agent.InstanceID == id {
				pin.Route = route
				return pin, nil
			}
		}
	} else {
		for _, connection := range s.connectedAgents(site) {
			if connection.instanceID == id && s.agentConnectionCurrent(context.WithValue(ctx, agentProbeKey{}, pin), connection) {
				pin.Local = connection
				return pin, nil
			}
		}
	}
	return nil, fmt.Errorf("Agent is offline")
}
func sameAgentPin(a, b *agentPin) bool {
	return a != nil && b != nil && a.Site == b.Site && a.ID == b.ID && a.Local == b.Local && a.Route.Agent.SetupRevision == b.Route.Agent.SetupRevision && a.Route.Agent.Generation == b.Route.Agent.Generation && a.Route.Node.ID == b.Route.Node.ID && a.Route.Node.Epoch == b.Route.Node.Epoch
}
func (s *Server) agentRouteAllowed(ctx context.Context, site, id string) bool {
	if id == "" {
		return true
	}
	a, ok := s.store.agent(id)
	if !ok || a.SiteID != site || a.Disabled || a.RequiresRotation {
		return false
	}
	if !a.PendingVerification {
		return true
	}
	pin, ok := ctx.Value(agentProbeKey{}).(*agentPin)
	return ok && pin.Site == site && pin.ID == id
}

// Reject connections captured before a configuration edit even during the
// interval before the owning node's next heartbeat closes them.
func (s *Server) agentConnectionCurrent(ctx context.Context, c *agentConnection) bool {
	if !s.agentRouteAllowed(ctx, c.siteID, c.instanceID) {
		return false
	}
	if c.instanceID == "" {
		return true
	}
	a, ok := s.store.agent(c.instanceID)
	return ok && (a.Enrollment == nil && c.setupRevision == 0 || a.Enrollment != nil && a.Enrollment.Revision == c.setupRevision)
}
func (s *Server) routingAgents(site string) []*agentConnection {
	live := s.connectedAgents(site)
	out := live[:0]
	for _, c := range live {
		if s.agentConnectionCurrent(context.Background(), c) {
			out = append(out, c)
		}
	}
	return out
}
func (s *Server) dialPinnedAgent(ctx context.Context, pin *agentPin, service, network, address string) (net.Conn, error) {
	if !s.agentRouteAllowed(ctx, pin.Site, pin.ID) {
		return nil, state.ErrAuthChanged
	}
	current, err := s.pinAgent(ctx, pin.Site, pin.ID)
	if err != nil || !sameAgentPin(pin, current) {
		return nil, fmt.Errorf("Agent connection changed; retry verification")
	}
	if s.cluster != nil {
		route := pin.Route
		if route.Node.ID == s.cluster.node.ID && route.Node.Epoch == s.cluster.node.Epoch {
			return s.dialLocalGeneration(ctx, pin.Site, service, route.Agent.Key, route.Agent.Generation, network, address)
		}
		return s.cluster.dialRemote(ctx, state.ClusterSnapshot{InstanceID: s.cluster.instanceID}, route, service, network, address)
	}
	c := pin.Local
	conn, err := s.tunnel.Dialer(c.key)(ctx, network, address)
	if err != nil {
		return nil, err
	}
	if c.closing.Load() {
		conn.Close()
		return nil, fmt.Errorf("Agent disconnected")
	}
	c.channels.Add(1)
	return &agentChannel{Conn: conn, agent: c}, nil
}

// A separate transport prevents a pool belonging to another Agent from making
// an unverified instance appear healthy. Every target retains normal TLS checks.
func (s *Server) probePinnedAgent(r *http.Request, svc Service, pin *agentPin) probeReport {
	report := newReport(svc)
	report.InstanceID = pin.ID
	start := time.Now()
	s.accessMu.RLock()
	cookie, err := r.Cookie(consoleCookie)
	if err != nil {
		s.accessMu.RUnlock()
		report.Failure = diagnostics.New("unauthorized", "authorization", "sign in required")
		return report
	}
	proofStarted := time.Now()
	resolution, err := s.resolveAuth(r.Context(), "session", digest(cookie.Value))
	user, ok := s.resolvedUser(resolution)
	current, found := s.store.service(svc.ID)
	if err != nil || !ok || !found || !sameRoute(svc, current) || !canManage(user, svc.OrganizationID, "sites:manage") {
		s.accessMu.RUnlock()
		report.Failure = diagnostics.New("unauthorized", "authorization", "site management permission required")
		return report
	}
	resolution.State.Services = []Service{svc}
	parent := context.WithValue(r.Context(), agentProbeKey{}, pin)
	if s.cluster != nil {
		parent = context.WithValue(parent, clusterAuthorityKey{}, clusterAuthority{Kind: "agent-probe", SessionKey: digest(cookie.Value), AgentID: pin.ID})
	}
	ctx, release := s.trackRequest(parent, user, grant{SessionKey: digest(cookie.Value), ServiceID: svc.ID, Expires: resolution.Session.Expires}, "", resolution, proofStarted)
	s.accessMu.RUnlock()
	defer release()
	ctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	transport := s.transport(svc.SiteID, svc.ID)
	transport.DisableKeepAlives = true
	defer transport.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, probeMethod(svc), probeURL(svc), nil)
	if err == nil {
		client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		var response *http.Response
		response, err = client.Do(request)
		if err == nil {
			response.Body.Close()
			report.Status = response.StatusCode
			report.Reachable = true
			report.Healthy = response.StatusCode >= 200 && response.StatusCode < 400
			if svc.HealthExpectedStatus != 0 {
				report.Healthy = response.StatusCode == svc.HealthExpectedStatus
			}
		}
	}
	report.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		report.Failure = s.describeFailure(svc.SiteID, err)
	}
	s.recordDiagnostic("agent_verification", user, report)
	return report
}

func (s *Server) verifySiteAgent(w http.ResponseWriter, r *http.Request, _ User) {
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	// Authenticate again inside each proof and the final write. Network checks do
	// not hold accessMu, so logout and resource/credential revocation can proceed.
	s.accessMu.RLock()
	user, _, ok := s.currentUser(r)
	site, found := s.store.site(r.PathValue("id"))
	original, exists := s.store.agent(r.PathValue("agentID"))
	if !ok || !found || !exists || original.SiteID != site.ID || !canManage(user, site.OrganizationID, "sites:manage") {
		s.accessMu.RUnlock()
		fail(w, 404, "registered Agent not found")
		return
	}
	if original.Enrollment == nil || !original.Enrollment.ExistingSite || original.Disabled || original.RequiresRotation {
		s.accessMu.RUnlock()
		fail(w, 400, "Agent is not awaiting verification")
		return
	}
	apps := siteApplications(s.store.snapshot(), site.ID)
	s.accessMu.RUnlock()
	pin, err := s.pinAgent(r.Context(), site.ID, original.ID)
	if err != nil {
		fail(w, 409, "Agent is offline")
		return
	}
	checks := make([]probeReport, len(apps))
	for i, app := range apps {
		checks[i] = newReport(app)
		checks[i].InstanceID = pin.ID
	}
	// Four bounded workers avoid serial application timeouts without unbounded fanout.
	jobs := make(chan int)
	done := make(chan struct{}, 4)
	for worker := 0; worker < 4; worker++ {
		go func() {
			defer func() { done <- struct{}{} }()
			for i := range jobs {
				checks[i] = s.probePinnedAgent(r, apps[i], pin)
			}
		}()
	}
enqueue:
	for i := range apps {
		select {
		case jobs <- i:
		case <-ctx.Done():
			break enqueue
		}
	}
	close(jobs)
	for worker := 0; worker < 4; worker++ {
		<-done
	}
	reachable := true
	for _, check := range checks {
		reachable = reachable && check.Reachable
	}
	if !reachable {
		jsonOut(w, 200, map[string]any{"agent": s.agentView(original), "checks": checks, "activated": false})
		return
	}
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	actor, _, valid := s.currentUser(r)
	currentPin, pinErr := s.pinAgent(r.Context(), site.ID, original.ID)
	if !valid || !canManage(actor, site.OrganizationID, "sites:manage") || pinErr != nil || !sameAgentPin(pin, currentPin) {
		fail(w, 409, "Agent connection or authority changed; retry verification")
		return
	}
	var out state.AgentRegistration
	err = s.updateAuthorized(r, actor, func(st *State) error {
		if !reflect.DeepEqual(apps, siteApplications(*st, site.ID)) {
			return fmt.Errorf("site applications changed; retry verification")
		}
		for i := range st.Agents {
			a := &st.Agents[i]
			if a.ID != original.ID || a.SiteID != site.ID {
				continue
			}
			before, _ := json.Marshal(original.Enrollment)
			after, _ := json.Marshal(a.Enrollment)
			if a.Disabled || a.RequiresRotation || a.TokenHash != original.TokenHash || a.PendingVerification != original.PendingVerification || string(before) != string(after) || !reflect.DeepEqual(a.Policy, original.Policy) {
				return fmt.Errorf("Agent setup changed; retry verification")
			}
			a.PendingVerification = false
			a.Enrollment.Completed = true
			out = *a
			return nil
		}
		return fmt.Errorf("registered Agent not found")
	})
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	s.audit("agent_verified", actor.Username, site.ID, out.ID)
	jsonOut(w, 200, map[string]any{"agent": s.agentView(out), "checks": checks, "activated": true})
}
