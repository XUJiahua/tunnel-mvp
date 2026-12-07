package control

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"testing"

	"github.com/XUJiahua/tunnel-mvp/internal/state"
	"github.com/gorilla/websocket"
)

type createdEnrollment struct {
	Site    Site      `json:"site"`
	Agent   agentView `json:"agent"`
	Service *Service  `json:"service"`
	Token   string    `json:"token"`
}

func enroll(t *testing.T, f *fixture, target string) createdEnrollment {
	t.Helper()
	res, body := f.request(t, "POST", "/api/sites/enroll", enrollmentInput{RequestID: randomID()[:16], URL: target, CIDRs: []string{"127.0.0.1/32"}}, f.cookie, "")
	if res.StatusCode != 201 {
		t.Fatalf("enrollment status %d", res.StatusCode)
	}
	return mustJSON[createdEnrollment](t, body)
}

func TestEnrollmentAddressInput(t *testing.T) {
	for _, tc := range []struct {
		name      string
		addresses []string
		want      []string
	}{
		{"server-ipv4", []string{"10.20.1.15"}, []string{"10.20.1.15/32"}},
		{"server-ipv6", []string{"fd00::15"}, []string{"fd00::15/128"}},
		{"mapped-ipv4", []string{"::ffff:10.20.1.15"}, []string{"10.20.1.15/32"}},
		{"explicit-network", []string{"10.20.1.15/24"}, []string{"10.20.1.0/24"}},
		{"mixed", []string{"10.20.1.15", "fd00::/64"}, []string{"10.20.1.15/32", "fd00::/64"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, rules, err := enrollmentTarget(enrollmentInput{URL: "https://grafana.internal:8443", CIDRs: tc.addresses})
			if err != nil {
				t.Fatal(err)
			}
			if len(rules) != len(tc.want) {
				t.Fatal("address count changed")
			}
			for i, rule := range rules {
				if rule.CIDR != tc.want[i] || rule.Host != "grafana.internal" || !reflect.DeepEqual(rule.Ports, []int{8443}) {
					t.Fatalf("target scope changed: %+v", rule)
				}
			}
		})
	}
	for _, addresses := range [][]string{nil, {"grafana.internal"}, {"10.20.1.999"}, {"10.20.1.0/33"}, make([]string, 17)} {
		if _, _, err := enrollmentTarget(enrollmentInput{URL: "https://grafana.internal:8443", CIDRs: addresses}); err == nil {
			t.Fatalf("invalid address input accepted: %v", addresses)
		}
	}
}

func TestEnrollmentAtomicCreationAndReplay(t *testing.T) {
	f := setup(t)
	in := enrollmentInput{RequestID: "request-one", URL: "http://127.0.0.1:3456"}
	res, body := f.request(t, "POST", "/api/sites/enroll", in, f.cookie, "")
	if res.StatusCode != 201 {
		t.Fatalf("create: %d", res.StatusCode)
	}
	out := mustJSON[createdEnrollment](t, body)
	if out.Site.TokenHash != "" || !out.Site.LegacyDisabled || out.Token == "" || out.Agent.Hostname != "" || !out.Agent.AutomaticName || out.Service == nil {
		t.Fatal("incorrect enrollment identity or credential boundary")
	}
	if !reflect.DeepEqual(out.Agent.Enrollment.Allow, []state.NetworkRule{{CIDR: "127.0.0.1/32", Ports: []int{3456}}}) {
		t.Fatal("IP target did not generate a narrow ACL")
	}
	_, local, err := enrollmentTarget(enrollmentInput{URL: "http://localhost:3456", CIDRs: []string{"10.20.0.0/16"}})
	if err != nil || len(local) != 2 || local[0].CIDR != "127.0.0.1/32" || local[1].CIDR != "::1/128" || local[0].Host != "localhost" {
		t.Fatal("localhost inherited a stale domain CIDR instead of the displayed loopback scope")
	}
	before := f.s.store.snapshot()
	res, body = f.request(t, "POST", "/api/sites/enroll", in, f.cookie, "")
	replay := mustJSON[createdEnrollment](t, body)
	if res.StatusCode != 200 || replay.Token != "" || replay.Agent.ID != out.Agent.ID || !reflect.DeepEqual(before, f.s.store.snapshot()) {
		t.Fatal("replay duplicated resources or disclosed credentials")
	}
	for _, bad := range []enrollmentInput{{RequestID: "overflow-port", URL: "http://127.0.0.1:9999999999999999999999"}, {RequestID: "invalid-port", URL: "http://127.0.0.1:70000"}, {RequestID: "bad-query", URL: "http://localhost:3456/?secret=value"}, {RequestID: "missing-network", URL: "http://grafana.internal:3000"}, {RequestID: "metadata", URL: "http://169.254.169.254"}, {RequestID: "bad-cidr", URL: "http://grafana.internal", CIDRs: []string{"all"}}, {RequestID: "request-one", URL: "http://127.0.0.1:9999"}} {
		res, _ = f.request(t, "POST", "/api/sites/enroll", bad, f.cookie, "")
		if res.StatusCode == 201 || !reflect.DeepEqual(before, f.s.store.snapshot()) {
			t.Fatal("invalid input changed state")
		}
	}
	res, body = f.request(t, "GET", "/api/agents", nil, f.cookie, "")
	var public []map[string]any
	if res.StatusCode != 200 || json.Unmarshal(body, &public) != nil {
		t.Fatal("Agent directory failed")
	}
	for _, row := range public {
		if row["token"] != nil || row["tokenHash"] != nil {
			t.Fatal("directory exposes credential")
		}
	}
}

func TestEnrollmentHostnameRenameReconnectAndScope(t *testing.T) {
	f := setup(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "connected") }))
	defer upstream.Close()
	out := enroll(t, f, upstream.URL)
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())
	host, err := os.Hostname()
	if err != nil || !state.ValidAgentHostname(host) {
		t.Fatal("test machine must have a valid hostname")
	}
	stop := namedAgent(t, f, out.Site, out.Agent.ID, out.Token, port)
	a, _ := f.s.store.agent(out.Agent.ID)
	site, _ := f.s.store.site(out.Site.ID)
	if a.Hostname != host || a.Name != host || site.Name != host {
		t.Fatal("actual Agent hostname was not recorded")
	}
	conn, err := f.s.dialSite(context.Background(), site.ID, out.Service.ID, "tcp", u.Host)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	path := "/api/sites/" + site.ID + "/agents/" + a.ID
	res, _ := f.request(t, "PATCH", path, map[string]any{"name": "设备别名", "siteName": "设备分组", "serviceName": "内网平台"}, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatalf("rename: %d", res.StatusCode)
	}
	after, _ := f.s.store.agent(a.ID)
	if after.TokenHash != a.TokenHash || after.ID != a.ID || after.AutomaticName || after.Hostname != host || !f.s.siteOnline(site.ID) {
		t.Fatal("rename changed identity or connection")
	}
	// A channel opened before renaming must remain usable.
	_, err = fmt.Fprintf(conn, "GET / HTTP/1.0\r\nHost: %s\r\n\r\n", u.Host)
	if err != nil {
		t.Fatal("rename closed an active channel")
	}
	if raw, e := io.ReadAll(conn); e != nil || len(raw) == 0 {
		t.Fatal("renamed channel failed")
	}
	stop()
	waitFor(t, func() bool { return !f.s.siteOnline(site.ID) })
	namedAgent(t, f, site, a.ID, out.Token, port)
	after, _ = f.s.store.agent(a.ID)
	site, _ = f.s.store.site(site.ID)
	if after.Name != "设备别名" || site.Name != "设备分组" {
		t.Fatal("reconnect overwrote manual names")
	}
	res, _ = f.request(t, "PATCH", path, map[string]string{"name": ""}, f.cookie, "")
	after, _ = f.s.store.agent(a.ID)
	if res.StatusCode != 200 || !after.AutomaticName || after.Name != host {
		t.Fatal("restore hostname failed")
	}
	before := f.s.store.snapshot()
	headers := http.Header{"Authorization": {"Bearer " + randomID()}, "X-Tunnel-Site": {site.ID}, "X-Tunnel-Instance": {a.ID}, "X-Tunnel-Hostname": {"forged-host"}}
	ws, response, _ := websocket.DefaultDialer.Dial("ws"+f.h.URL[4:]+"/tunnel/connect", headers)
	if ws != nil {
		ws.Close()
		t.Fatal("invalid credential connected")
	}
	if response == nil || response.StatusCode != 401 || !reflect.DeepEqual(before, f.s.store.snapshot()) {
		t.Fatal("unauthenticated metadata changed state")
	}
	res, _ = f.request(t, "DELETE", "/api/services/"+out.Service.ID, nil, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatal("deleting an enrolled application left an invalid reference")
	}
}

func TestEnrollmentPermissionAndOrganizationIsolation(t *testing.T) {
	f := setup(t)
	if err := f.s.store.update(func(st *State) error {
		st.Organizations = append(st.Organizations, state.Organization{ID: "ops-org", Name: "Ops"}, state.Organization{ID: "foreign-org", Name: "Foreign"})
		st.Roles = append(st.Roles, state.Role{ID: "site-operator", OrganizationID: "ops-org", Name: "Site operator", Permissions: []string{"sites:manage"}})
		st.Users = append(st.Users, User{ID: "operator", OrganizationID: "ops-org", RoleID: "site-operator", Username: "operator", Role: "viewer", PasswordHash: st.Users[0].PasswordHash, SiteIDs: []string{}, ServiceIDs: []string{}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res, _ := f.request(t, "POST", "/api/login", map[string]string{"username": "operator", "password": testPassword}, nil, "")
	if res.StatusCode != 200 {
		t.Fatal("operator login failed")
	}
	cookie := res.Cookies()[0]
	before := f.s.store.snapshot()
	for _, input := range []enrollmentInput{{RequestID: "no-app-permission", URL: "http://127.0.0.1:3000"}, {RequestID: "foreign-scope", OrganizationID: "foreign-org", CIDRs: []string{"10.0.0.0/24"}}} {
		res, _ = f.request(t, "POST", "/api/sites/enroll", input, cookie, "")
		if res.StatusCode == 201 || !reflect.DeepEqual(before, f.s.store.snapshot()) {
			t.Fatal("enrollment escaped permissions or organization")
		}
	}
	res, body := f.request(t, "POST", "/api/sites/enroll", enrollmentInput{RequestID: "device-only", CIDRs: []string{"10.0.0.0/24"}}, cookie, "")
	if res.StatusCode != 201 {
		t.Fatalf("device-only status %d", res.StatusCode)
	}
	out := mustJSON[createdEnrollment](t, body)
	if out.Site.OrganizationID != "ops-org" || out.Service != nil {
		t.Fatal("device-only changed application permissions")
	}
	foreign := enroll(t, f, "http://127.0.0.1:3000")
	for _, method := range []string{"GET", "PUT", "PATCH"} {
		path := "/api/sites/" + foreign.Site.ID + "/agents"
		var data any
		if method == "PUT" {
			path += "/" + foreign.Agent.ID + "/enrollment"
			data = enrollmentInput{URL: "http://127.0.0.1:8080"}
		}
		if method == "PATCH" {
			path += "/" + foreign.Agent.ID
			data = map[string]string{"name": "stolen"}
		}
		res, _ = f.request(t, method, path, data, cookie, "")
		if res.StatusCode == 200 {
			t.Fatal("cross-organization enrollment access")
		}
	}
}

func TestEnrollmentRetargetAndManualSiteName(t *testing.T) {
	f := setup(t)
	out := enroll(t, f, "http://127.0.0.1:3000")
	path := "/api/sites/" + out.Site.ID + "/agents/" + out.Agent.ID + "/enrollment"
	res, body := f.request(t, "PUT", path, enrollmentInput{URL: "http://grafana.internal:8081", CIDRs: []string{"10.20.0.0/16"}}, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatalf("retarget status %d", res.StatusCode)
	}
	updated := mustJSON[createdEnrollment](t, body)
	if updated.Agent.ID != out.Agent.ID || updated.Service.ID != out.Service.ID || updated.Service.URL != "http://grafana.internal:8081" || updated.Agent.Enrollment.Allow[0].Host != "grafana.internal" {
		t.Fatal("retarget replaced identity or lost host pinning")
	}
	res, _ = f.request(t, "PATCH", "/api/sites/"+out.Site.ID, map[string]string{"name": "手工分组"}, f.cookie, "")
	if res.StatusCode != 200 {
		t.Fatal("site rename failed")
	}
	headers := http.Header{"Authorization": {"Bearer " + out.Token}, "X-Tunnel-Site": {out.Site.ID}, "X-Tunnel-Instance": {out.Agent.ID}, "X-Tunnel-Hostname": {"test-host"}}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+f.h.URL[4:]+"/tunnel/connect", headers)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	site, _ := f.s.store.site(out.Site.ID)
	if site.Name != "手工分组" {
		t.Fatal("first connection overwrote an explicit site name")
	}
}

func TestPostgresEnrollmentControl(t *testing.T) {
	t.Setenv("TUNNEL_TEST_STORAGE", "postgres")
	for _, test := range []struct {
		name string
		run  func(*testing.T)
	}{{"atomic", TestEnrollmentAtomicCreationAndReplay}, {"hostname", TestEnrollmentHostnameRenameReconnectAndScope}, {"permissions", TestEnrollmentPermissionAndOrganizationIsolation}, {"retarget", TestEnrollmentRetargetAndManualSiteName}, {"move", TestEnrollmentApplicationMove}} {
		t.Run(test.name, test.run)
	}
}

func TestEnrollmentApplicationMove(t *testing.T) {
	for _, bulk := range []bool{false, true} {
		t.Run(fmt.Sprint(bulk), func(t *testing.T) {
			f := setup(t)
			source := enroll(t, f, "http://127.0.0.1:3000")
			destination := enroll(t, f, "http://127.0.0.1:8080")
			method, path := "PATCH", "/api/services/"+source.Service.ID
			var data any = map[string]string{"name": source.Service.Name, "url": source.Service.URL, "siteID": destination.Site.ID}
			if bulk {
				method, path = "POST", "/api/services/bulk-move"
				data = map[string]any{"ids": []string{source.Service.ID}, "siteID": destination.Site.ID}
			}
			res, body := f.request(t, method, path, data, f.cookie, "")
			if res.StatusCode != 200 {
				t.Fatalf("move status %d: %s", res.StatusCode, body)
			}
			a, _ := f.s.store.agent(source.Agent.ID)
			if a.Enrollment.ServiceID != "" || a.Enrollment.URL != source.Service.URL {
				t.Fatal("move retained a foreign-site enrollment reference or lost local setup")
			}
		})
	}
}
