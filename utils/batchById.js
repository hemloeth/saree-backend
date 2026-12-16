// Combine independent public lookups arriving in the same event-loop turn.
// No completed value is cached. Keep groups small so one callback cannot
// wake an unlimited number of responses at once.
export function batchById(fetchRows) {
    const pending = new Map();
    return function read(id, scope) {
        let group = pending.get(scope);
        if (!group) {
            group = [];
            pending.set(scope, group);
            const jobs = group;
            setImmediate(async () => {
                if (pending.get(scope) === jobs) pending.delete(scope);
                try {
                    const ids = new Map(jobs.map(job => [job.key, job.id]));
                    const rows = await fetchRows([...ids.values()], scope);
                    const found = new Map(rows.map(row => [String(row._id), row]));
                    for (const job of jobs) job.resolve(found.get(job.key));
                } catch (error) {
                    for (const job of jobs) job.reject(error);
                }
            });
        }
        return new Promise((resolve, reject) => {
            group.push({ id, key: String(id), resolve, reject });
            if (group.length >= 32) pending.delete(scope);
        });
    };
}
