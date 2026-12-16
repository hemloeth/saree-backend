// A fixed lifetime keeps insertion order equal to expiry order. Replacements
// move to the end. One unreferenced timer cleans up even when traffic stops.
export class ExpiringMap {
    #items = new Map();
    #timer;
    #ttl;
    #limit;

    constructor(ttl, limit = Infinity) {
        this.#ttl = ttl;
        this.#limit = limit;
    }

    get(key) {
        const entry = this.#items.get(key);
        if (entry && entry.until > Date.now()) return entry.value;
        if (entry) this.#items.delete(key);
    }

    set(key, value) {
        if (!(this.#ttl > 0) || this.#limit < 1) return;
        this.#items.delete(key);
        if (this.#items.size >= this.#limit) {
            this.#items.delete(this.#items.keys().next().value);
        }
        this.#items.set(key, { until: Date.now() + this.#ttl, value });
        if (!this.#timer) this.#sweep();
    }

    #sweep() {
        this.#timer = undefined;
        const now = Date.now();
        for (const [key, entry] of this.#items) {
            if (entry.until > now) {
                this.#timer = setTimeout(() => this.#sweep(), Math.min(entry.until - now, 2147483647));
                this.#timer.unref();
                return;
            }
            this.#items.delete(key);
        }
    }
}
