import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";

function Island({ host, Component, onMount }) {
  useLayoutEffect(() => {
    onMount(host);
  }, [host, onMount]);
  return <Component />;
}

export function renderIsland(host, Component, onMount) {
  createRoot(host).render(<Island host={host} Component={Component} onMount={onMount} />);
}
