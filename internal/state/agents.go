package state

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type AgentRegistration struct {
	PendingVerification bool             `json:"pendingVerification,omitempty"`
	Hostname            string           `json:"hostname,omitempty"`
	AutomaticName       bool             `json:"automaticName,omitempty"`
	AutomaticSiteName   bool             `json:"automaticSiteName,omitempty"`
	Enrollment          *AgentEnrollment `json:"enrollment,omitempty"`
	Policy              *AgentPolicy     `json:"policy,omitempty"`
	RequiresRotation    bool             `json:"requiresRotation,omitempty"`
	ID                  string           `json:"id"`
	SiteID              string           `json:"siteID"`
	Name                string           `json:"name"`
	TokenHash           string           `json:"tokenHash"`
	Disabled            bool             `json:"disabled,omitempty"`
	CreatedAt           time.Time        `json:"createdAt"`
}

// AgentEnrollment contains non-secret setup information, never an Agent token.
type AgentEnrollment struct {
	Revision     uint64        `json:"revision,omitempty"`
	ExistingSite bool          `json:"existingSite,omitempty"`
	RequestID    string        `json:"requestID"`
	Allow        []NetworkRule `json:"allow"`
	ServiceID    string        `json:"serviceID,omitempty"`
	URL          string        `json:"url,omitempty"`
	Completed    bool          `json:"completed,omitempty"`
}

func ValidAgentHostname(host string) bool {
	if host == "" || len(host) > 100 || !utf8.ValidString(host) || strings.TrimSpace(host) != host {
		return false
	}
	for _, r := range host {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune("._-", r) {
			return false
		}
	}
	return true
}

func ValidAgentID(id string) bool { return id != "legacy" && resourceID.MatchString(id) }
func validateAgents(s *State) error {
	counts := map[string]int{}
	sites, ids, tokens := map[string]bool{}, map[string]bool{}, map[string]bool{}
	requests := map[string]bool{}
	services := map[string]string{}
	for _, svc := range s.Services {
		services[svc.ID] = svc.SiteID
	}
	for _, site := range s.Sites {
		sites[site.ID] = true
		tokens[site.TokenHash] = true
	}
	for _, a := range s.Agents {
		if a.PendingVerification && (a.Enrollment == nil || !a.Enrollment.ExistingSite || a.Enrollment.Completed) {
			return fmt.Errorf("pending Agent requires incomplete existing-site enrollment")
		}
		if a.Hostname != "" && !ValidAgentHostname(a.Hostname) || a.AutomaticSiteName && a.Enrollment == nil {
			return fmt.Errorf("invalid Agent hostname or automatic site name")
		}
		if e := a.Enrollment; e != nil {
			if !e.ExistingSite && e.Revision != 0 || e.ExistingSite && (e.Revision == 0 || e.Revision >= 1<<63 || e.ServiceID != "" || e.URL != "" || a.AutomaticSiteName || a.PendingVerification == e.Completed) {
				return fmt.Errorf("invalid existing-site Agent admission state")
			}
			if !resourceID.MatchString(e.RequestID) || requests[e.RequestID] || len(e.Allow) == 0 || e.ServiceID != "" && services[e.ServiceID] != a.SiteID {
				return fmt.Errorf("invalid Agent enrollment or application reference")
			}
			if e.URL != "" {
				if _, err := ApplicationURL(e.URL); err != nil {
					return fmt.Errorf("invalid Agent enrollment target")
				}
			}
			if err := ValidateAgentPolicy(&AgentPolicy{Version: PolicyVersion(e.Allow), Allow: e.Allow}); err != nil {
				return err
			}
			requests[e.RequestID] = true
		}
		if err := ValidateAgentPolicy(a.Policy); err != nil {
			return err
		}
		hash, err := hex.DecodeString(a.TokenHash)
		if !ValidAgentID(a.ID) || ids[a.ID] || !sites[a.SiteID] || !validName(a.Name) || err != nil || len(hash) != sha256.Size || tokens[a.TokenHash] || a.CreatedAt.IsZero() || (a.RequiresRotation && !a.Disabled) {
			return fmt.Errorf("invalid agent registration or site reference")
		}
		counts[a.SiteID]++
		if counts[a.SiteID] > 16 {
			return fmt.Errorf("at most 16 registered Agents per site")
		}
		ids[a.ID], tokens[a.TokenHash] = true, true
	}
	return nil
}
