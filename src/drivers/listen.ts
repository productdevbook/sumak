/** The channel as a quoted identifier; `db.listen()` has checked the name. */
export const channelName = (channel: string): string => `"${channel.replaceAll('"', '""')}"`

/** For a client that reconnects by itself and does not say why the connection was lost. */
export const connectionLost = (code: string): Error =>
  Object.assign(new Error("the connection of the listener was lost"), { code })
