/** A volume of a compose service: a host directory, a named volume of the project, or a tmpfs. */
export type ComposeVolume =
  | { type: 'bind'; source: string; target: string; readOnly: boolean }
  | { type: 'volume'; name: string; target: string; readOnly: boolean }
  | { type: 'tmpfs'; target: string };

/** One service of a compose file, as far as untainer reads it. */
export interface ComposeService {
  image: string;
  env: Record<string, string>;
  /** `ports:` with a host port: what to publish on 127.0.0.1. */
  publish: Array<{ host: number; container: number }>;
  /** Every container port of `ports:`, published or not: what the container listens on. */
  ports: number[];
  volumes: ComposeVolume[];
  dependsOn: string[];
  /** `command:`, as words (a string is split as a shell would, without expansions). */
  command?: string[];
}

/** A compose file, as far as untainer reads it. */
export interface ComposeProject {
  /** `name:`, else the directory's name. */
  name: string;
  services: Record<string, ComposeService>;
  /** Named volumes (`volumes:` at the top). */
  volumes: string[];
  /** Keys untainer does not support, by their path (`services.web.healthcheck`): ignored. */
  ignored: string[];
}
