def parse_amount(text):
    """'$1,234.50' -> 1234.5"""
    return float(text.replace("$", "").replace(",", "").strip())
