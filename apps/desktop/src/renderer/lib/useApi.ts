import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, get } from "./api";

/** Loads `path` (skips when null); `reload()` refetches. Stale responses are ignored. `status`: the failed call's HTTP status. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    if (path === null) return;
    const ticket = ++latest.current;
    setLoading(true);
    try {
      const result = await get<T>(path);
      if (ticket === latest.current) {
        setData(result);
        setError(null);
        setStatus(null);
      }
    } catch (e) {
      if (ticket === latest.current) {
        setError((e as Error).message);
        setStatus(e instanceof ApiError ? e.status : null);
      }
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, error, status, loading, reload: load, setData };
}

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
