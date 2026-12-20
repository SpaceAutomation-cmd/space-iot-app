/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SCADA_ENGINE_URL?: string;
  readonly VITE_SPACEIOT_CORE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
