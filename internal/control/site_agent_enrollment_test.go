package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/XUJiahua/tunnel-mvp/internal/state"
)

type verifiedAgent struct {
	Agent     agentView     `json:"agent"`
	Checks    []probeReport `json:"checks"`
	Activated bool          `json:"activated"`
}

func enrollSiteInstance(t *testing.T, f *fixture, site Site, apps ...Service) createdEnrollment {
	t.Helper()
	body := enrollmentInput{RequestID: randomID()[:16], CIDRs: []string{"127.0.0.1"}}
	for _, app := range apps {
		body.Applications = append(body.Applications, agentApplicationInput{ServiceID: app.ID})
	}
	res, data := f.request(t, "POST", "/api/sites/"+site.ID+"/agents/enroll", body, f.cookie, "")
	if res.StatusCode != 201 {
		t.Fatalf("enrollment: %d %s", res.StatusCode, data)
	}
	return mustJSON[createdEnrollment](t, data)
}
func TestSiteAgentEnrollmentPinnedVerificationAndRouting(t *testing.T) {
	f := setup(t)
	site, _ := f.site(t, "existing site")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "healthy") }))
	defer upstream.Close()
	app := f.service(t, site, "existing application", upstream.URL)
	before := f.s.store.snapshot()
	old, token := registerAgent(t, f, site, "healthy existing Agent")
	namedAgent(t, f, site, old.ID, token, portOf(upstream.URL))
	registered := enrollSiteInstance(t, f, site, app)
	now := f.s.store.snapshot()
	if !reflect.DeepEqual(before.Sites, now.Sites) || !reflect.DeepEqual(before.Services, now.Services) || !registered.Agent.PendingVerification || registered.Token == "" {
		t.Fatal("additional enrollment changed shared resources or skipped admission")
	}
	stored, _ := f.s.store.agent(registered.Agent.ID)
	res, data := f.request(t, "POST", "/api/sites/"+site.ID+"/agents/enroll", enrollmentInput{RequestID: stored.Enrollment.RequestID, Applications: []agentApplicationInput{{ServiceID: app.ID}}}, f.cookie, "")
	replay := mustJSON[createdEnrollment](t, data)
	if res.StatusCode != 200 || replay.Token != "" || replay.Agent.ID != registered.Agent.ID || len(f.s.store.snapshot().Agents) != 2 {
		t.Fatal("registration replay duplicated or leaked credential")
	}
	stop := namedAgent(t, f, site, registered.Agent.ID, registered.Token, portOf(upstream.URL)+1)
	for i := 0; i < 4; i++ {
		conn, err := f.s.dialSite(context.Background(), site.ID, app.ID, "tcp", strings.TrimPrefix(upstream.URL, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		if conn.(*agentChannel).agent.instanceID != old.ID {
			t.Fatal("pending Agent received normal traffic")
		}
		conn.Close()
	}
	path := "/api/sites/" + site.ID + "/agents/" + registered.Agent.ID
	res, data = f.request(t, "POST", path+"/verify", nil, f.cookie, "")
	check := mustJSON[verifiedAgent](t, data)
	if res.StatusCode != 200 || check.Activated || len(check.Checks) != 1 || check.Checks[0].Reachable || check.Checks[0].InstanceID != registered.Agent.ID || !check.Agent.PendingVerification {
		t.Fatalf("healthy old Agent hid new ACL failure: %d %s", res.StatusCode, data)
	}
	res, _ = f.request(t, "PATCH", path, map[string]bool{"enrollmentComplete": true, "disabled": false}, f.cookie, "")
	if res.StatusCode == 200 {
		t.Fatal("completion bypassed verification")
	}
	stop()
	waitFor(t, func() bool { return !f.s.tunnel.HasSession(agentKey(site.ID, registered.Agent.ID)) })
	namedAgent(t, f, site, registered.Agent.ID, registered.Token, portOf(upstream.URL))
	res, data = f.request(t, "POST", path+"/verify", nil, f.cookie, "")
	check = mustJSON[verifiedAgent](t, data)
	if res.StatusCode != 200 || !check.Activated || check.Agent.PendingVerification || !check.Agent.Enrollment.Completed || len(check.Checks) != 1 || !check.Checks[0].Reachable || check.Checks[0].InstanceID != registered.Agent.ID {
		t.Fatalf("verification failed: %d %s", res.StatusCode, data)
	}
	selected := map[string]bool{}
	for i := 0; i < 4; i++ {
		conn, err := f.s.dialSite(context.Background(), site.ID, app.ID, "tcp", strings.TrimPrefix(upstream.URL, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		selected[conn.(*agentChannel).agent.instanceID] = true
		conn.Close()
	}
	if len(selected) != 2 {
		t.Fatal("verified Agent never joined forwarding")
	}
	res, data = f.request(t, "PUT", path+"/enrollment", enrollmentInput{Applications: []agentApplicationInput{{ServiceID: app.ID}}}, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatal(string(data))
	}
	changed, _ := f.s.store.agent(registered.Agent.ID)
	if !changed.PendingVerification || changed.Enrollment.Completed {
		t.Fatal("configuration edit retained admission")
	}
	if !f.s.siteOnline(site.ID) {
		t.Fatal("editing new Agent interrupted healthy existing Agent")
	}
}

func TestSiteAgentEnrollmentPermissionsAndAllApplications(t *testing.T) {
	f := setup(t)
	site, _ := f.site(t, "managed")
	app := f.service(t, site, "first", "http://127.0.0.1:8080")
	second := f.service(t, site, "second", "http://app.internal:8090")
	if err := f.s.store.update(func(st *State) error {
		st.Organizations = append(st.Organizations, state.Organization{ID: "foreign-org", Name: "Foreign"})
		st.Roles = append(st.Roles, state.Role{ID: "site-operator", OrganizationID: "", Name: "Site operator", Permissions: []string{"sites:manage"}})
		st.Users = append(st.Users, User{ID: "site-operator", OrganizationID: "", RoleID: "site-operator", Username: "operator", Role: "viewer", PasswordHash: st.Users[0].PasswordHash, SiteIDs: []string{}, ServiceIDs: []string{}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res, _ := f.request(t, "POST", "/api/login", map[string]string{"username": "operator", "password": testPassword}, nil, "")
	if res.StatusCode != 200 {
		t.Fatal("operator login")
	}
	cookie := res.Cookies()[0]
	res, data := f.request(t, "GET", "/api/sites/"+site.ID+"/agent-setup", nil, cookie, "")
	if res.StatusCode != 200 || strings.Contains(string(data), "tokenHash") || !strings.Contains(string(data), second.ID) {
		t.Fatal("site operator setup scope")
	}
	for _, apps := range [][]agentApplicationInput{{{ServiceID: app.ID}}, {{ServiceID: app.ID}, {ServiceID: second.ID}}, {{ServiceID: app.ID}, {ServiceID: "foreign", CIDRs: []string{"10.0.0.1"}}}} {
		before := f.s.store.snapshot()
		res, _ = f.request(t, "POST", "/api/sites/"+site.ID+"/agents/enroll", enrollmentInput{RequestID: randomID()[:16], Applications: apps}, cookie, "")
		if res.StatusCode == 201 || !reflect.DeepEqual(before, f.s.store.snapshot()) {
			t.Fatal("incomplete target set created resources")
		}
	}
	res, data = f.request(t, "POST", "/api/sites/"+site.ID+"/agents/enroll", enrollmentInput{RequestID: randomID()[:16], Applications: []agentApplicationInput{{ServiceID: app.ID}, {ServiceID: second.ID, CIDRs: []string{"10.0.0.1"}}}}, cookie, "")
	if res.StatusCode != 201 {
		t.Fatalf("site-only operator cannot enroll: %d %s", res.StatusCode, data)
	}
	var value map[string]json.RawMessage
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatal(err)
	}
	out := mustJSON[createdEnrollment](t, data)
	a, _ := f.s.store.agent(out.Agent.ID)
	if len(a.Enrollment.Allow) != 2 || a.Enrollment.Allow[1].Host != "app.internal" || a.Enrollment.Allow[1].Ports[0] != 8090 {
		t.Fatal("generated rules broadened or lost host/port")
	}
	foreign, _ := f.site(t, "foreign")
	if err := f.s.store.update(func(st *State) error {
		for i := range st.Sites {
			if st.Sites[i].ID == foreign.ID {
				st.Sites[i].OrganizationID = "foreign-org"
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, route := range []string{"/agent-setup", "/agents"} {
		res, body := f.request(t, "GET", "/api/sites/"+foreign.ID+route, nil, cookie, "")
		if res.StatusCode == 200 && string(body) != "[]\n" {
			t.Fatal("cross-organization setup leaked")
		}
	}
}

func TestSiteAgentNoApplicationsWaitsForOwnConnection(t *testing.T) {
	f := setup(t)
	site, _ := f.site(t, "empty")
	out := enrollSiteInstance(t, f, site)
	path := "/api/sites/" + site.ID + "/agents/" + out.Agent.ID + "/verify"
	res, _ := f.request(t, "POST", path, nil, f.cookie, "")
	if res.StatusCode != 409 {
		t.Fatal("offline Agent verified")
	}
	namedAgent(t, f, site, out.Agent.ID, out.Token, 80)
	if f.s.siteOnline(site.ID) || f.s.siteAgentCount(site.ID) != 0 {
		t.Fatal("pending-only site considered available")
	}
	res, data := f.request(t, "POST", path, nil, f.cookie, "")
	if res.StatusCode != 200 || !mustJSON[verifiedAgent](t, data).Activated || !f.s.siteOnline(site.ID) {
		t.Fatalf("empty-site admission: %d %s", res.StatusCode, data)
	}
}

func TestPostgresSiteAgentVerificationAcrossNodes(t *testing.T) {
	f := newClusterFixture(t)
	site, _ := f.site(t, "cluster setup")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "healthy") }))
	defer upstream.Close()
	app := f.service(t, site, "app", upstream.URL)
	old, token := registerAgent(t, f.fixture, site, "healthy")
	f.agentNode.Store(0)
	f.connectAgentInstance(t, site, old.ID, token, portOf(upstream.URL))
	out := enrollSiteInstance(t, f.fixture, site, app)
	f.agentNode.Store(1)
	stop := f.connectAgentInstance(t, site, out.Agent.ID, out.Token, portOf(upstream.URL)+1)
	// The receiving node independently requires site management, even if a
	// regular viewer can access this application and knows the instance ID.
	if err := f.s.store.update(func(st *State) error {
		st.Roles = append(st.Roles, state.Role{ID: "setup-operator", Name: "Setup operator", Permissions: []string{"sites:manage"}})
		st.Users = append(st.Users,
			User{ID: "setup-operator", Username: "setup-operator", Role: "viewer", RoleID: "setup-operator", PasswordHash: st.Users[0].PasswordHash, SiteIDs: []string{}, ServiceIDs: []string{}},
			User{ID: "setup-viewer", Username: "setup-viewer", Role: "viewer", PasswordHash: st.Users[0].PasswordHash, SiteIDs: []string{site.ID}, ServiceIDs: []string{}},
		)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, username := range []string{"setup-operator", "setup-viewer"} {
		login, _ := f.request(t, "POST", "/api/login", map[string]string{"username": username, "password": testPassword}, nil, "")
		if login.StatusCode != 200 {
			t.Fatal("probe actor login")
		}
		request := clusterStreamRequest{AgentKey: agentKey(site.ID, out.Agent.ID), Authority: clusterAuthority{Kind: "agent-probe", AgentID: out.Agent.ID, SessionKey: digest(login.Cookies()[0].Value)}}
		_, release, err := f.nodes[1].cluster.authorizeStream(context.Background(), request, app, time.Now())
		if release != nil {
			release()
		}
		if (username == "setup-operator") != (err == nil) {
			t.Fatalf("receiver probe permission for %s: %v", username, err)
		}
	}
	path := "/api/sites/" + site.ID + "/agents/" + out.Agent.ID
	res, data := f.request(t, "POST", path+"/verify", nil, f.cookie, "")
	result := mustJSON[verifiedAgent](t, data)
	if res.StatusCode != 200 || result.Activated || len(result.Checks) != 1 || result.Checks[0].Reachable || result.Checks[0].InstanceID != out.Agent.ID {
		t.Fatalf("cross-node probe used healthy old Agent: %d %s", res.StatusCode, data)
	}
	if f.nodes[0].siteAgentCount(site.ID) != 1 {
		t.Fatal("cluster counted pending Agent as serving")
	}
	stop()
	waitFor(t, func() bool {
		view, err := f.nodes[0].cluster.repo.ClusterRoutes(context.Background(), site.ID)
		if err != nil {
			return false
		}
		for _, r := range view.Routes {
			if r.Agent.InstanceID == out.Agent.ID {
				return false
			}
		}
		return true
	})
	f.connectAgentInstance(t, site, out.Agent.ID, out.Token, portOf(upstream.URL))
	res, data = f.request(t, "POST", path+"/verify", nil, f.cookie, "")
	result = mustJSON[verifiedAgent](t, data)
	if res.StatusCode != 200 || !result.Activated || result.Agent.PendingVerification || result.Checks[0].InstanceID != out.Agent.ID {
		t.Fatalf("cross-node verification: %d %s", res.StatusCode, data)
	}
	res, data = f.request(t, "PUT", path+"/enrollment", enrollmentInput{Applications: []agentApplicationInput{{ServiceID: app.ID}}}, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatal(string(data))
	}
	waitFor(t, func() bool {
		f.nodes[1].tunnelMu.Lock()
		defer f.nodes[1].tunnelMu.Unlock()
		c := f.nodes[1].connections[agentKey(site.ID, out.Agent.ID)]
		return c == nil || c.closing.Load() || c.setupRevision == 2
	})
	if f.nodes[0].siteAgentCount(site.ID) != 1 {
		t.Fatal("remote reconfiguration harmed healthy Agent or retained pending route")
	}
}

func TestSiteAgentVerificationRejectsConcurrentChanges(t *testing.T) {
	for _, change := range []string{"disable", "logout", "application"} {
		t.Run(change, func(t *testing.T) {
			f := setup(t)
			site, _ := f.site(t, "verification race")
			started, release := make(chan struct{}, 1), make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case started <- struct{}{}:
				default:
				}
				select {
				case <-release:
				case <-r.Context().Done():
				}
			}))
			defer upstream.Close()
			defer close(release)
			app := f.service(t, site, "app", upstream.URL)
			out := enrollSiteInstance(t, f, site, app)
			namedAgent(t, f, site, out.Agent.ID, out.Token, portOf(upstream.URL))
			path := "/api/sites/" + site.ID + "/agents/" + out.Agent.ID
			done := make(chan struct{})
			var response *http.Response
			var body []byte
			go func() { defer close(done); response, body = f.request(t, "POST", path+"/verify", nil, f.cookie, "") }()
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("verification did not reach target")
			}
			var res *http.Response
			switch change {
			case "disable":
				res, _ = f.request(t, "PATCH", path, map[string]bool{"disabled": true}, f.cookie, "")
			case "logout":
				res, _ = f.request(t, "POST", "/api/logout", nil, f.cookie, "")
			case "application":
				res, _ = f.request(t, "PATCH", "/api/services/"+app.ID, map[string]string{"name": app.Name, "url": upstream.URL + "/changed"}, f.cookie, "")
			}
			if res.StatusCode >= 300 {
				t.Fatalf("concurrent %s: %d", change, res.StatusCode)
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("verification blocked revocation")
			}
			if response.StatusCode == 200 && mustJSON[verifiedAgent](t, body).Activated {
				t.Fatal("stale verification admitted Agent")
			}
			a, _ := f.s.store.agent(out.Agent.ID)
			if !a.PendingVerification || a.Enrollment.Completed {
				t.Fatal("concurrent change retained admission")
			}
		})
	}
}
