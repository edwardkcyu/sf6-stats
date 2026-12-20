interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_EXTENSION_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "*.html" {
  const html: import("bun").HTMLBundle;
  export default html;
}

declare module "*.css";
