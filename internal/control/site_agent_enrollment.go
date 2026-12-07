package control

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/XUJiahua/tunnel-mvp/internal/state"
)

type agentApplicationInput struct {
	ServiceID string   `json:"serviceID"`
	CIDRs     []string `json:"cidrs"`
}

func siteApplications(st State, site string) []Service {
	apps := []Service{}
	for _, app := range st.Services {
		if app.SiteID == site {
			apps = append(apps, app)
		}
	}
	return apps
}

func (s *Server) agentSetup(w http.ResponseWriter, r *http.Request, u User) {
	site, ok := s.store.site(r.PathValue("id"))
	if !ok || !canManage(u, site.OrganizationID, "sites:manage") {
		fail(w, 404, "site not found")
		return
	}
	site.TokenHash = ""
	jsonOut(w, 200, map[string]any{"site": site, "services": siteApplications(s.store.snapshot(), site.ID)})
}

// Rules are derived from current applications, never from caller supplied URLs.
// Domain addresses must be confirmed by the operator on the Agent's network.
func siteEnrollmentRules(st State, site string, body enrollmentInput) ([]state.NetworkRule, error) {
	if body.URL != "" {
		return nil, fmt.Errorf("existing-site enrollment cannot change applications")
	}
	apps := siteApplications(st, site)
	if len(apps) == 0 {
		if len(body.Applications) != 0 {
			return nil, fmt.Errorf("site applications changed; reload setup")
		}
		_, rules, err := enrollmentTarget(enrollmentInput{CIDRs: body.CIDRs})
		return rules, err
	}
	inputs := map[string][]string{}
	for _, input := range body.Applications {
		if _, exists := inputs[input.ServiceID]; exists {
			return nil, fmt.Errorf("duplicate application")
		}
		inputs[input.ServiceID] = input.CIDRs
	}
	if len(inputs) != len(apps) {
		return nil, fmt.Errorf("confirm every application in this site")
	}
	rules := []state.NetworkRule{}
	seen := map[string]bool{}
	for _, app := range apps {
		addresses, ok := inputs[app.ID]
		if !ok {
			return nil, fmt.Errorf("site applications changed; reload setup")
		}
		_, allow, err := enrollmentTarget(enrollmentInput{URL: app.URL, CIDRs: addresses})
		if err != nil {
			return nil, err
		}
		for _, rule := range allow {
			raw, _ := json.Marshal(rule)
			if !seen[string(raw)] {
				rules = append(rules, rule)
				seen[string(raw)] = true
			}
		}
	}
	if err := state.ValidateAgentPolicy(&state.AgentPolicy{Version: state.PolicyVersion(rules), Allow: rules}); err != nil {
		return nil, err
	}
	return rules, nil
}

func (s *Server) enrollSiteAgent(w http.ResponseWriter, r *http.Request, u User) {
	var body enrollmentInput
	if !decode(w, r, &body) {
		return
	}
	if !state.ValidAgentID(body.RequestID) {
		fail(w, 400, "接入请求 ID 无效")
		return
	}
	siteID := r.PathValue("id")
	token := randomID()
	var out state.AgentRegistration
	var site Site
	created := false
	err := s.updateAuthorized(r, u, func(st *State) error {
		found := false
		for _, v := range st.Sites {
			if v.ID == siteID && canManage(u, v.OrganizationID, "sites:manage") {
				site = v
				found = true
			}
		}
		if !found {
			return fmt.Errorf("site not found")
		}
		rules, err := siteEnrollmentRules(*st, siteID, body)
		if err != nil {
			return err
		}
		count := 0
		for _, a := range st.Agents {
			if a.SiteID == siteID {
				count++
			}
			if a.Enrollment != nil && a.Enrollment.RequestID == body.RequestID {
				if a.SiteID != siteID || !a.Enrollment.ExistingSite || state.PolicyVersion(a.Enrollment.Allow) != state.PolicyVersion(rules) {
					return fmt.Errorf("接入请求 ID 已被使用")
				}
				out = a
				return nil
			}
		}
		if count >= 16 {
			return fmt.Errorf("at most 16 registered Agents per site")
		}
		out = state.AgentRegistration{ID: randomID()[:16], SiteID: siteID, Name: "等待设备连接", AutomaticName: true, TokenHash: digest(token), CreatedAt: time.Now().UTC(), PendingVerification: true, Enrollment: &state.AgentEnrollment{RequestID: body.RequestID, Allow: rules, ExistingSite: true, Revision: 1}}
		st.Agents = append(st.Agents, out)
		created = true
		return nil
	})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	code := 200
	if created {
		code = 201
		s.audit("agent_enrollment_created", u.Username, siteID, out.ID)
	} else {
		token = ""
	}
	site.TokenHash = ""
	jsonOut(w, code, map[string]any{"site": site, "agent": s.agentView(out), "service": nil, "token": token})
}

func (s *Server) updateSiteAgentEnrollment(w http.ResponseWriter, r *http.Request, u User, body enrollmentInput) {
	var out state.AgentRegistration
	err := s.updateAuthorized(r, u, func(st *State) error {
		siteID := r.PathValue("id")
		found := false
		for _, site := range st.Sites {
			if site.ID == siteID && canManage(u, site.OrganizationID, "sites:manage") {
				found = true
			}
		}
		if !found {
			return fmt.Errorf("site not found")
		}
		rules, err := siteEnrollmentRules(*st, siteID, body)
		if err != nil {
			return err
		}
		for i := range st.Agents {
			a := &st.Agents[i]
			if a.ID != r.PathValue("agentID") || a.SiteID != siteID || a.Enrollment == nil || !a.Enrollment.ExistingSite {
				continue
			}
			a.Enrollment.Revision++
			a.Enrollment.Allow = rules
			a.Enrollment.Completed = false
			a.PendingVerification = true
			out = *a
			return nil
		}
		return fmt.Errorf("Agent enrollment not found")
	})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	s.disconnectAgent(out.SiteID, out.ID)
	s.audit("agent_enrollment_updated", u.Username, out.SiteID, out.ID)
	jsonOut(w, 200, map[string]any{"agent": s.agentView(out), "service": nil})
}
