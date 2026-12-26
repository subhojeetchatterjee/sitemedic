package shop

// Discounted returns total minus percent% of it.
func Discounted(total float64, percent int) float64 {
	return total - total*float64(percent)/100
}
