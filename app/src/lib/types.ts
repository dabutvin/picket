// Mirror of services/api/src/types.ts (the app can't import across packages under Metro).
/** `sent` means Lightroom has it; only the uploader sets it. */
export type PhotoStatus = 'unreviewed' | 'pick' | 'reject' | 'sent';
/** What a swipe or a grid action may set. */
export type Decision = Exclude<PhotoStatus, 'sent'>;
export type LightroomStatus = 'queued' | 'uploading' | 'done' | 'duplicate' | 'failed';

export interface LightroomInfo {
  status: LightroomStatus;
  updatedAt: string;
  assetId?: string;
  albumId?: string;
  error?: string;
  /** Failed only because the Adobe sign-in is gone, not because of this photo. */
  reason?: 'reconnect';
  attempts?: number;
}

export interface Photo {
  photoId: string;
  status: PhotoStatus;
  capturedAt: string;
  uploadedAt: string;
  /** Set each time the preview Lambda (re)writes the previews; versions the image cache key. */
  processedAt?: string;
  /** When the row last changed (any write); orders the change feed. */
  changedAt?: string;
  decidedAt?: string;
  rawKey: string;
  fileName: string;
  previewKey: string;
  thumbKey: string;
  previewUrl: string;
  thumbUrl: string;
  width?: number;
  height?: number;
  bytes?: number;
  camera?: string;
  lens?: string;
  iso?: string;
  shutter?: string;
  aperture?: string;
  lightroomStatus?: LightroomStatus;
  lightroom?: LightroomInfo;
}

export interface PhotoPage {
  items: Photo[];
  cursor?: string;
}

/** GET /photos/changes: rows changed after `since`, oldest change first. */
export interface ChangesPage {
  items: Photo[];
  cursor?: string;
  /** Server time taken before the query; the next call's `since` (minus an overlap). */
  until: string;
}

/** POST /photos/urls: fresh signed URLs for photos whose cached ones expired. */
export interface UrlsResult {
  photos: Record<string, { thumbUrl: string; previewUrl: string }>;
}

export interface Stats {
  photos: Record<PhotoStatus, number>;
  lightroom: Record<LightroomStatus, number>;
}

export interface LightroomStatusView {
  connected: boolean;
  /** Adobe refuses the stored sign-in. Absent from an API deployed before it existed. */
  needsReconnect?: boolean;
  email?: string;
  catalogId?: string;
  albumId?: string;
  albumName: string;
  storage?: { used: number; limit: number };
  connectedAt?: string;
  oauth: { clientId: string; scopes: string[]; redirectUri: string; authorizeUrl: string; tokenUrl: string };
}

export interface ReceiverSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  secureProtocol: true;
  passiveMode: true;
  passivePorts: string;
  instanceState: string;
  passwordReload?: 'applied' | 'pending' | 'failed';
}

export type ReceiverPowerAction = 'start' | 'stop';

/** POST /lightroom/send: queue these picks, or every pick that is not already on its way. */
export interface SendRequest {
  photoIds?: string[];
  all?: boolean;
}

export interface SendResult {
  /** Picks now queued. */
  photos: Photo[];
  /** Ids that were not queued: not a pick, already uploading, or already in Lightroom. */
  skipped: string[];
}

export interface ConnectRequest {
  refreshToken: string;
  accessToken?: string;
  expiresIn?: number;
}
