/** Morph loader: four small squares that drift apart, turn and round off, then meet again. */
export function morphLoader(size: "sm" | "lg" = "lg"): HTMLElement {
  const loader = document.createElement("span");
  loader.className = `morph-loader morph-${size}`;
  loader.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 4; i++) loader.append(document.createElement("i"));
  return loader;
}

/** Big loader in a container (the name is kept from the old hextech animation). */
export function hextechLoader(container: HTMLElement): () => void {
  const loader = morphLoader("lg");
  container.append(loader);
  return () => loader.remove();
}
