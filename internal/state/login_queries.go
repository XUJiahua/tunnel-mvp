package state

import "fmt"

// LoginReader is separate from UserReader so old repository adapters remain
// compatible. A failed point read must never fall back to a stale snapshot.
type LoginReader interface {
	UserByUsername(string) (User, bool, error)
	UserByIdentity(Identity) (User, bool, error)
}

func (s *Store) UserByUsername(username string) (User, bool, error) {
	return s.loginUser(username, nil)
}
func (s *Store) UserByIdentity(identity Identity) (User, bool, error) {
	return s.loginUser("", &identity)
}
func (s *Store) loginUser(username string, identity *Identity) (User, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return User{}, false, fmt.Errorf("state store is closed")
	}
	if identity == nil && username == "" || identity != nil && (identity.Issuer == "" || identity.Subject == "") {
		return User{}, false, nil
	}
	var u User
	var found bool
	var err error
	if identity == nil {
		u, found, err = s.disk.readUser("username=?", username)
	} else {
		u, found, err = s.disk.readUser("oidc_issuer=? AND oidc_subject=? AND oidc_issuer!=''", identity.Issuer, identity.Subject)
	}
	if err != nil {
		s.queryReadFailures.Add(1)
	}
	return u, found, err
}
