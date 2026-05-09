// Vite ?raw imports — return file contents as a string.
declare module "*.wgsl?raw" {
  const src: string;
  export default src;
}

declare module "*.wgsl" {
  const src: string;
  export default src;
}
