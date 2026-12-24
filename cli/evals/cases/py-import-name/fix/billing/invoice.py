from billing.utils import parse_amount


def invoice_total(lines):
    return round(sum(parse_amount(amount) * qty for amount, qty in lines), 2)
