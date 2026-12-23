/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Public HTTPS origin phones use to reach the API; defaults to the console's own origin. */
  readonly VITE_PUBLIC_API_ORIGIN?: string;
}
