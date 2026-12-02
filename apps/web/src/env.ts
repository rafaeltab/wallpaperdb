// Browser builds supply Vite's environment. Compiled Node tests use the process environment.
export const env = import.meta.env ?? process.env;
