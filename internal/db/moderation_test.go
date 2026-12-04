package db

import "testing"

func TestAppOwnerRoleIsNonStaff(t *testing.T) {
	if RoleRank("app_owner") != 0 {
		t.Fatalf("expected app_owner rank 0, got %d", RoleRank("app_owner"))
	}
	if CanModerate("app_owner", "user") {
		t.Fatal("app_owner must not be able to moderate users")
	}
	if !CanModerate("moderator", "app_owner") {
		t.Fatal("moderator should outrank app_owner")
	}
	if IsStaffRole("app_owner") {
		t.Fatal("app_owner must not be treated as a staff role")
	}
}
