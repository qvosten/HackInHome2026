package reserve

import (
	"maps"
	"reflect"
	"testing"
)

// Free units + all holders' full kits must equal the initial stock,
// both after import and after cancelling any one reservation.
func FuzzReservationBalance(f *testing.F) {
	f.Add(`{"stock":{"X":1},"requests":[{"id":"R1","priority":1,"items":{"X":1}},{"id":"R2","priority":3,"items":{"X":1}}]}`)
	f.Add(`{"warehouses":{"A":{"X":2},"B":{"Y":1}},"requests":[{"id":"R1","warehouse":"B","priority":1,"items":{"X":2,"Y":1}}]}`)
	f.Add(`{"stock":{},"requests":[]}`)
	f.Fuzz(func(t *testing.T, raw string) {
		s, err := Load([]byte(raw))
		if err != nil {
			return
		}
		check := func() {
			t.Helper()
			state := s.Snapshot()
			left := maps.Clone(state.Stock)
			for _, r := range state.Requests {
				if r.Status == Reserved {
					for code, q := range r.Items {
						left[code] -= q
						if left[code] < 0 {
							t.Fatalf("overallocated %q", code)
						}
					}
				}
				if (r.Status == Waiting) != (len(r.Deficit) > 0) {
					t.Fatalf("incorrect deficit for %q", r.ID)
				}
			}
			if !maps.Equal(left, state.FreeStock) || !maps.Equal(left, s.Export().FreeStock) {
				t.Fatal("stock not conserved")
			}
			for _, w := range state.Warehouses {
				for code, q := range w.FreeStock {
					if q < 0 || q > w.Stock[code] {
						t.Fatalf("invalid local stock of %q", code)
					}
				}
			}
		}
		check()
		before := s.Snapshot()
		for _, holder := range before.Requests {
			if holder.Status != Reserved {
				continue
			}
			if _, err := s.Cancel(holder.ID); err != nil {
				t.Fatal(err)
			}
			check()
			after := s.Snapshot()
			for i, r := range before.Requests {
				if r.Status == Reserved && r.ID != holder.ID && !reflect.DeepEqual(r, after.Requests[i]) {
					t.Fatalf("cancelling %q changed %q", holder.ID, r.ID)
				}
			}
			break
		}
	})
}
