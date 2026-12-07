package state

import (
	"fmt"
	"os"
	"path/filepath"
)

func writeTemp(dir string, data []byte) (string, error) {
	if int64(len(data)) > maxSnapshotBytes {
		return "", fmt.Errorf("state snapshot exceeds 64 MiB")
	}
	f, err := os.CreateTemp(dir, ".tunnel-state-*")
	if err != nil {
		return "", err
	}
	name := f.Name()
	ok := false
	defer func() {
		_ = f.Close()
		if !ok {
			_ = os.Remove(name)
		}
	}()
	if _, err = f.Write(data); err != nil {
		return "", err
	}
	if err = f.Sync(); err != nil {
		return "", err
	}
	if err = f.Close(); err != nil {
		return "", err
	}
	ok = true
	return name, nil
}

// linkNew publishes only complete, synced files and never replaces a target.
// A hard link keeps this no-clobber operation atomic on supported local filesystems.
func linkNew(source, target string) error {
	if err := os.Link(source, target); err != nil {
		return fmt.Errorf("publish %s without overwrite: %w", filepath.Base(target), err)
	}
	return nil
}
