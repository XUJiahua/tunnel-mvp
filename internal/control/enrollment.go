package control

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/XUJiahua/tunnel-mvp/internal/config"
	"github.com/XUJiahua/tunnel-mvp/internal/state"
)

type enrollmentInput struct {
	OrganizationID string   `json:"organizationID"`
	RequestID      string   `json:"requestID"`
	URL            string   `json:"url"`
	CIDRs          []string `json:"cidrs"`
}

func enrollmentTarget(body enrollmentInput) (*url.URL, []state.NetworkRule, error) {
	var target *url.URL
	var err error
	port, host := 0, ""
	if body.URL != "" {
		target, err = config.TargetURL(strings.TrimSpace(body.URL))
		if err != nil {
			return nil, nil, fmt.Errorf("请填写不含凭据、查询参数或片段的 HTTP / HTTPS 地址")
		}
		host = target.Hostname()
		port = 80
		if target.Scheme == "https" {
			port = 443
		}
		if target.Port() != "" {
			port, err = strconv.Atoi(target.Port())
			if err != nil || port < 1 || port > 65535 {
				return nil, nil, fmt.Errorf("目标端口必须在 1–65535 之间")
			}
		}
	}
	ports := []int{80, 443}
	if port != 0 {
		ports = []int{port}
	}
	if ip, e := netip.ParseAddr(host); e == nil {
		ip = ip.Unmap()
		if ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
			return nil, nil, fmt.Errorf("此目标地址不能用于 Agent 接入")
		}
		return target, []state.NetworkRule{{CIDR: netip.PrefixFrom(ip, ip.BitLen()).String(), Ports: ports}}, nil
	}
	cidrs := body.CIDRs
	if host == "localhost" {
		cidrs = []string{"127.0.0.1/32", "::1/128"}
	}
	if len(cidrs) == 0 || len(cidrs) > 16 {
		return nil, nil, fmt.Errorf("请填写应用服务器的 IP 地址或允许访问的网段，最多 16 条")
	}
	rules := []state.NetworkRule{}
	for _, raw := range cidrs {
		raw = strings.TrimSpace(raw)
		prefix, e := netip.ParsePrefix(raw)
		if ip, ipErr := netip.ParseAddr(raw); ipErr == nil {
			ip = ip.Unmap()
			prefix, e = netip.PrefixFrom(ip, ip.BitLen()), nil
		}
		if e != nil {
			return nil, nil, fmt.Errorf("请填写有效 IP 地址（例如 10.20.1.15）或网段（例如 10.20.1.0/24）")
		}
		rules = append(rules, state.NetworkRule{CIDR: prefix.Masked().String(), Host: host, Ports: ports})
	}
	if err := state.ValidateAgentPolicy(&state.AgentPolicy{Version: state.PolicyVersion(rules), Allow: rules}); err != nil {
		return nil, nil, fmt.Errorf("目标主机名或允许规则无效")
	}
	return target, rules, nil
}

func targetDisplayName(target *url.URL) string {
	if target == nil {
		return "等待设备连接"
	}
	name := target.Host
	for len(name) > 100 {
		_, size := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-size]
	}
	return name
}

// createEnrollment commits all resources together. A replay returns the existing
// non-secret setup; it never invents or silently rotates a lost credential.
func (s *Server) createEnrollment(w http.ResponseWriter, r *http.Request, u User) {
	var body enrollmentInput
	if !decode(w, r, &body) {
		return
	}
	if !state.ValidAgentID(body.RequestID) {
		fail(w, 400, "接入请求 ID 无效")
		return
	}
	target, rules, err := enrollmentTarget(body)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if target != nil && !hasPermission(u, "applications:manage") {
		fail(w, 403, "创建应用需要应用管理权限")
		return
	}
	canonicalURL := ""
	if target != nil {
		canonicalURL = target.String()
	}
	token, siteToken := randomID(), randomID()
	site := Site{ID: randomID()[:16], Name: targetDisplayName(target), LegacyDisabled: true, TokenHash: digest(siteToken), CreatedAt: time.Now().UTC()}
	a := state.AgentRegistration{ID: randomID()[:16], SiteID: site.ID, Name: "等待设备连接", TokenHash: digest(token), CreatedAt: site.CreatedAt, AutomaticName: true, AutomaticSiteName: true,
		Enrollment: &state.AgentEnrollment{RequestID: body.RequestID, Allow: rules, URL: canonicalURL}}
	var svc *Service
	created := false
	err = s.updateAuthorized(r, u, func(st *State) error {
		org, e := selectedOrganization(*st, u, body.OrganizationID)
		if e != nil || !canManage(u, org, "sites:manage") {
			return fmt.Errorf("无权在该组织接入设备")
		}
		for _, existing := range st.Agents {
			if existing.Enrollment == nil || existing.Enrollment.RequestID != body.RequestID {
				continue
			}
			for _, v := range st.Sites {
				if v.ID == existing.SiteID && v.OrganizationID == org {
					if existing.Enrollment.URL != canonicalURL || state.PolicyVersion(existing.Enrollment.Allow) != state.PolicyVersion(rules) {
						return fmt.Errorf("接入请求已创建，请继续已有接入后再修改目标")
					}
					site, a = v, existing
					for _, app := range st.Services {
						if app.ID == a.Enrollment.ServiceID {
							copy := app
							svc = &copy
						}
					}
					return nil
				}
			}
			return fmt.Errorf("接入请求 ID 已被使用")
		}
		site.OrganizationID = org
		st.Sites = append(st.Sites, site)
		if target != nil {
			app := Service{ID: randomID()[:16], Name: targetDisplayName(target), SiteID: site.ID, OrganizationID: org, URL: canonicalURL}
			st.Services = append(st.Services, app)
			a.Enrollment.ServiceID = app.ID
			svc = &app
		}
		st.Agents = append(st.Agents, a)
		created = true
		return nil
	})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	site.TokenHash = ""
	code := http.StatusOK
	if created {
		code = http.StatusCreated
		s.audit("agent_enrollment_created", u.Username, site.ID, a.ID)
	} else {
		token = ""
	}
	jsonOut(w, code, map[string]any{"site": site, "agent": s.agentView(a), "service": svc, "token": token})
}

func (s *Server) updateEnrollment(w http.ResponseWriter, r *http.Request, u User) {
	var body enrollmentInput
	if !decode(w, r, &body) {
		return
	}
	target, rules, err := enrollmentTarget(body)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if target != nil && !hasPermission(u, "applications:manage") {
		fail(w, 403, "修改应用需要应用管理权限")
		return
	}
	var out state.AgentRegistration
	var svc *Service
	changedService := ""
	err = s.updateAuthorized(r, u, func(st *State) error {
		var site *Site
		for i := range st.Sites {
			if st.Sites[i].ID == r.PathValue("id") && canManage(u, st.Sites[i].OrganizationID, "sites:manage") {
				site = &st.Sites[i]
			}
		}
		if site == nil {
			return fmt.Errorf("site not found")
		}
		for i := range st.Agents {
			a := &st.Agents[i]
			if a.ID != r.PathValue("agentID") || a.SiteID != site.ID || a.Enrollment == nil {
				continue
			}
			if target == nil && a.Enrollment.ServiceID != "" {
				return fmt.Errorf("已有应用不能在接入配置中清空，请在应用页明确删除")
			}
			a.Enrollment.Allow = rules
			if target != nil {
				for j := range st.Services {
					if st.Services[j].ID == a.Enrollment.ServiceID {
						app := &st.Services[j]
						if app.URL != target.String() {
							changedService = app.ID
							app.URL = target.String()
						}
						svc = app
					}
				}
				if svc == nil {
					app := Service{ID: randomID()[:16], SiteID: site.ID, OrganizationID: site.OrganizationID, Name: targetDisplayName(target), URL: target.String()}
					st.Services = append(st.Services, app)
					svc = &app
					a.Enrollment.ServiceID = app.ID
				}
				a.Enrollment.URL = target.String()
			}
			a.Enrollment.Completed = false
			out = *a
			return nil
		}
		return fmt.Errorf("Agent enrollment not found")
	})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if changedService != "" {
		s.revokeService(changedService)
	}
	s.audit("agent_enrollment_updated", u.Username, out.SiteID, out.ID)
	jsonOut(w, 200, map[string]any{"agent": s.agentView(out), "service": svc})
}

func (s *Server) recordAgentHostname(r *http.Request) error {
	hostname, instance, siteID := r.Header.Get("X-Tunnel-Hostname"), r.Header.Get("X-Tunnel-Instance"), r.Header.Get("X-Tunnel-Site")
	if instance == "" || !state.ValidAgentHostname(hostname) {
		return nil // Old clients and invalid display metadata retain existing names.
	}
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	a, ok := s.store.agent(instance)
	if !ok || a.SiteID != siteID || a.Disabled || !constantEqual(a.TokenHash, digest(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))) {
		return state.ErrAuthChanged
	}
	if a.Hostname == hostname && !a.AutomaticSiteName {
		return nil
	}
	return s.store.update(func(st *State) error {
		for i := range st.Agents {
			a := &st.Agents[i]
			if a.ID != instance || a.SiteID != siteID {
				continue
			}
			if a.Disabled || !constantEqual(a.TokenHash, digest(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))) {
				return state.ErrAuthChanged
			}
			a.Hostname = hostname
			if a.AutomaticName {
				a.Name = hostname
			}
			if a.AutomaticSiteName {
				for j := range st.Sites {
					if st.Sites[j].ID == siteID {
						st.Sites[j].Name = hostname
					}
				}
				a.AutomaticSiteName = false
			}
			return nil
		}
		return state.ErrAuthChanged
	})
}

// agentDownload serves only the currently running executable, never a path
// supplied by the caller. No read lock is held while streaming immutable bytes.
func (s *Server) agentDownload(w http.ResponseWriter, r *http.Request) {
	u, _, ok := s.currentUser(r)
	if !ok {
		fail(w, 401, "sign in required")
		return
	}
	if !hasPermission(u, "sites:manage") {
		fail(w, 403, "site management permission required")
		return
	}
	path, err := os.Executable()
	if runtime.GOOS == "linux" {
		path = "/proc/self/exe"
	}
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	f, err := os.Open(path)
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		fail(w, 503, "Agent checksum unavailable")
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	name := "tunnel"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	if r.URL.Query().Get("download") != "1" {
		jsonOut(w, 200, map[string]string{"os": runtime.GOOS, "arch": runtime.GOARCH, "version": s.cfg.RuntimeVersion, "sha256": sum, "filename": name, "url": "/api/agent-download?download=1"})
		return
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	info, err := f.Stat()
	if err != nil {
		fail(w, 503, "Agent binary unavailable")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("X-Content-SHA256", sum)
	_, _ = io.Copy(w, f)
}
