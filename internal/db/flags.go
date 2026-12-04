package db

import (
	"database/sql/driver"
	"fmt"
	"strings"
)

// RoleFlags exposes user roles as 0/1 integer flags in JSON responses while keeping
// internal RBAC checks tied to users.role.
type RoleFlags struct {
	IsMod        int `json:"is_mod"`
	IsAdmin      int `json:"is_admin"`
	IsSuperAdmin int `json:"is_super_admin"`
	IsOwner      int `json:"is_owner"`
	IsAppOwner   int `json:"is_app_owner"`
}

func ResolveRoleFlags(role string) RoleFlags {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "moderator":
		return RoleFlags{IsMod: 1}
	case "admin":
		return RoleFlags{IsAdmin: 1}
	case "super_admin":
		return RoleFlags{IsSuperAdmin: 1}
	case "owner":
		return RoleFlags{IsOwner: 1}
	case "app_owner":
		return RoleFlags{IsAppOwner: 1}
	default:
		return RoleFlags{}
	}
}

// BoolFlag behaves like bool in Go and PostgreSQL while marshaling to 1/0 in JSON
// and accepting both 1/0 and true/false on unmarshal.
type BoolFlag bool

func (b BoolFlag) MarshalJSON() ([]byte, error) {
	if b {
		return []byte("1"), nil
	}
	return []byte("0"), nil
}

func (b *BoolFlag) UnmarshalJSON(data []byte) error {
	switch strings.TrimSpace(string(data)) {
	case "1", "true":
		*b = true
		return nil
	case "0", "false", "null":
		*b = false
		return nil
	default:
		return fmt.Errorf("invalid boolean flag %s (expected 0/1 or true/false)", string(data))
	}
}

func (b *BoolFlag) Scan(src any) error {
	switch v := src.(type) {
	case bool:
		*b = BoolFlag(v)
		return nil
	case int64:
		*b = BoolFlag(v != 0)
		return nil
	case nil:
		*b = false
		return nil
	default:
		return fmt.Errorf("cannot scan %T into BoolFlag", src)
	}
}

func (b BoolFlag) Value() (driver.Value, error) {
	return bool(b), nil
}
