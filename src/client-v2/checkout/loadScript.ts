const loading = new Map<string, Promise<void>>();

/** Loads a gateway's browser script once per page. A failed load can be retried. */
export function loadScript(src: string): Promise<void> {
  if (!loading.has(src)) {
    const promise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        loading.delete(src);
        script.remove();
        reject(new Error(`Could not load ${src}`));
      };
      document.head.appendChild(script);
    });
    loading.set(src, promise);
  }
  return loading.get(src);
}
