export declare const DEFAULT_INSTANCE_PORT: number;
export declare const DEFAULT_INSTANCE_PREFIX: string;
export declare const DEFAULT_INSTANCE_HOST: string;

export interface InstanceOptions {
  /** gigradar's data directory; a relative `home` is resolved against it. */
  dataDir?: string;
  /** Default "mnemosyne". */
  home?: string;
  /** Default 8488; 0 lets the OS pick. */
  port?: number;
  host?: string;
  collectionPrefix?: string;
  reservedPorts?: number[];
  /** The Mnemosyne launcher. Default "mnemosyne" (on PATH). */
  bin?: string;
}

export declare function instanceCommand(options?: InstanceOptions): {
  command: string;
  args: string[];
  home: string;
  port: number;
  collectionPrefix: string;
};
