import java.util.HashMap;
import java.util.Map;

public class Main {
    static final Map<String, Integer> stock = new HashMap<>(Map.of("pen", 3, "ink", 0));

    /** Units to order so that `item` has at least `target` in stock. Unknown items have none. */
    static int toOrder(String item, int target) {
        int have = stock.getOrDefault(item, 0);
        return Math.max(0, target - have);
    }

    static void check(int got, int want, String what) {
        if (got != want) throw new AssertionError(what + ": got " + got + ", want " + want);
    }

    public static void main(String[] args) {
        check(toOrder("pen", 5), 2, "pen");
        check(toOrder("ink", 4), 4, "ink");
        check(toOrder("paper", 10), 10, "paper (not stocked yet)");
        System.out.println("ok");
    }
}
