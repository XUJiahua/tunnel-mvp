package state

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	"github.com/gofrs/flock"
)

const SQLite = "sqlite"

// Repository makes state changes atomic: rejected callbacks or failed durable
// writes leave the committed snapshot unchanged. Each returned snapshot is owned
// by the caller. One process owns a data directory for the entire open lifetime.
type Repository interface {
	Snapshot() State
	Update(func(*State) error) error
	Close() error
}
type Store struct {
	queryReadFailures atomic.Uint64
	mu                sync.RWMutex
	state             State
	disk              *sqliteBackend
	lock              *flock.Flock
	closed            bool
	epoch             string
	revision          uint64
}

func Filename(kind string) (string, error) {
	switch kind {
	case SQLite:
		return "state.db", nil
	default:
		return "", fmt.Errorf("local storage must be sqlite")
	}
}
func lockDir(dir string) (*flock.Flock, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, ".tunnel.lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	lock := flock.New(path)
	ok, err := lock.TryLock()
	if err != nil {
		_ = lock.Close()
		return nil, err
	}
	if !ok {
		_ = lock.Close()
		return nil, fmt.Errorf("data directory is in use; stop the Server or other storage command first")
	}
	// Never unlink this file: doing so would let another process lock a new inode.
	return lock, nil
}
func lockExistingDir(dir string) (*flock.Flock, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("data directory is not a directory")
	}
	return lockDir(dir)
}

var sqliteSidecars = []string{"state.db-journal", "state.db-wal", "state.db-shm"}

func rejectSidecars(dir string) error {
	for _, name := range sqliteSidecars {
		if found, err := exists(filepath.Join(dir, name)); err != nil {
			return err
		} else if found {
			return fmt.Errorf("SQLite sidecar %s exists without a usable target; recover/inspect the old directory first", name)
		}
	}
	return nil
}
func exists(path string) (bool, error) {
	_, err := os.Stat(path)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, err
}

// Open opens the SQLite repository. initialize is called only when the database
// does not exist, never when an existing database cannot be read or validated.
func Open(dir, kind string, initialize func() (State, error)) (*Store, error) {
	name, err := Filename(kind)
	if err != nil {
		return nil, err
	}
	lock, err := lockDir(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{lock: lock}
	var epoch [16]byte
	if _, err = rand.Read(epoch[:]); err != nil {
		_ = lock.Close()
		return nil, err
	}
	s.epoch = hex.EncodeToString(epoch[:])
	success := false
	defer func() {
		if !success {
			if s.disk != nil {
				_ = s.disk.close()
			}
			_ = lock.Close()
		}
	}()
	if err := rejectPostgresBinding(dir); err != nil {
		return nil, err
	}
	if err := CheckOperationsRestore(dir); err != nil {
		return nil, err
	}
	dbExists, err := exists(filepath.Join(dir, "state.db"))
	if err != nil {
		return nil, err
	}
	if !dbExists {
		if err := rejectSidecars(dir); err != nil {
			return nil, err
		}
	}
	path := filepath.Join(dir, name)
	if dbExists {
		s.disk, s.state, err = openSQLite(path)
	} else {
		if initialize == nil {
			return nil, fmt.Errorf("state does not exist")
		}
		s.state, err = initialize()
		if err == nil {
			err = Validate(&s.state)
		}
		if err == nil {
			err = publishSQLite(dir, s.state)
		}
		if err == nil {
			s.disk, s.state, err = openSQLite(path)
		}
	}
	if err != nil {
		return nil, err
	}
	if err = Validate(&s.state); err != nil {
		return nil, err
	}
	success = true
	return s, nil
}
func (s *Store) Snapshot() State { s.mu.RLock(); defer s.mu.RUnlock(); return Clone(s.state) }
func (s *Store) Update(fn func(*State) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return fmt.Errorf("state store is closed")
	}
	next := Clone(s.state)
	if err := fn(&next); err != nil {
		return err
	}
	if err := Validate(&next); err != nil {
		return err
	}
	if err := s.disk.save(next); err != nil {
		return err
	}
	s.state = Clone(next)
	s.revision++
	return nil
}
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return errors.Join(s.disk.close(), s.lock.Close())
}
