export interface Account {
  id: string;
  username: string;
  name: string;
}
export interface RoomMessage {
  id: number;
  author: Account;
  text: string;
  createdAt: number;
}
export interface MessagePage {
  messages: RoomMessage[];
  more: boolean;
}
export interface SavedAccount {
  user: Account;
  token: string;
}
export interface SavedRoom {
  id: string;
  name: string;
  code: string;
  host: string;
  port: number;
  owner: boolean;
  participant: string;
  members: Account[];
}
export interface RoomInvitation {
  id: string;
  room: { id: string; name: string };
  from: Account;
  createdAt: number;
}
export interface BrowserSession {
  accounts: Account[];
  csrf: string;
}
export interface BrowserHandoff {
  handoffId: string;
  user: Account;
  room: Pick<SavedRoom, "id" | "name">;
  confirmationRequired: boolean;
}
