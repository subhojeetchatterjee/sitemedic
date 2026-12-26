package shop

import "testing"

func TestDiscounted(t *testing.T) {
	cases := []struct {
		total   float64
		percent int
		want    float64
	}{
		{200, 15, 170},
		{80, 25, 60},
		{50, 0, 50},
		{40, 100, 0},
	}
	for _, c := range cases {
		if got := Discounted(c.total, c.percent); got != c.want {
			t.Errorf("Discounted(%v, %d) = %v, want %v", c.total, c.percent, got, c.want)
		}
	}
}
