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

export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  user?: User;
  member?: { user: User };
  /** Install type ("0" server, "1" user) mapped to the ID it was installed for. */
  authorizing_integration_owners?: Record<string, string>;
  data?: {
    type: number;
    target_id: string;
    resolved?: { messages?: Record<string, Message> };
  };
}
