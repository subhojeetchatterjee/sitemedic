/// Items on page `page` (0-based) when showing `per_page` items per page.
pub fn page<T: Clone>(items: &[T], page: usize, per_page: usize) -> Vec<T> {
    let start = page * per_page;
    if start >= items.len() {
        return Vec::new();
    }
    let end = (start + per_page).min(items.len());
    items[start..end].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_page() {
        assert_eq!(page(&[1, 2, 3, 4, 5], 0, 2), vec![1, 2]);
    }

    #[test]
    fn last_page_is_partial() {
        assert_eq!(page(&[1, 2, 3, 4, 5], 2, 2), vec![5]);
    }

    #[test]
    fn past_the_end_is_empty() {
        assert_eq!(page(&[1, 2, 3], 5, 2), Vec::<i32>::new());
    }
}
