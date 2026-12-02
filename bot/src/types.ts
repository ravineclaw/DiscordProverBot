export interface User {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface Message {
  id: string;
  channel_id: string;
  author: User;
  content?: string;
  timestamp: string;
  edited_timestamp?: string | null;
  webhook_id?: string;
  attachments?: { id: string; filename: string; size: number }[];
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
  data?: {
    type: number;
    target_id: string;
    resolved?: { messages?: Record<string, Message> };
  };
}
