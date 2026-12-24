from billing.utils import parse_price


def invoice_total(lines):
    return round(sum(parse_price(amount) * qty for amount, qty in lines), 2)
