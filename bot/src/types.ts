export interface User {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  bot?: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  content_type?: string;
  /** Set when Discord converted the upload, for example a PNG kept as WebP. The link still serves the original. */
  original_content_type?: string;
  width?: number | null;
  height?: number | null;
}

export interface Message {
  id: string;
  channel_id: string;
  author: User;
  content?: string;
  timestamp: string;
  edited_timestamp?: string | null;
  webhook_id?: string;
  attachments?: Attachment[];
  message_snapshots?: { message: { content?: string; attachments?: Attachment[] } }[];
}

/** A webhook event from Discord. Type 0 is a ping with no event. */
export interface AppEvent {
  version: number;
  application_id: string;
  type: number;
  event?: {
    type: string;
    timestamp: string;
    data?: { integration_type?: number; user?: User; scopes?: string[] };
  };
}

export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  user?: User;
  member?: { user: User };
  /** Where the command was run: 0 server, 1 DM with the bot, 2 other DM or group DM. */
  context?: number;
  data?: {
    type: number;
    target_id: string;
    resolved?: { messages?: Record<string, Message> };
  };
}
