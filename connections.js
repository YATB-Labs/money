// Return only display fields. Client registrations may contain secret hashes.
export async function listConnections(oauth) {
  const grants = [];
  let cursor;
  do {
    const page = await oauth.listUserGrants("owner", { cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  const clients = new Map();
  return Promise.all(
    grants
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(async (g) => {
        if (!clients.has(g.clientId)) {
          clients.set(
            g.clientId,
            oauth.lookupClient(g.clientId).catch(() => null),
          );
        }
        const client = await clients.get(g.clientId);
        const name = client?.clientName;
        return {
          id: g.id,
          clientId: g.clientId,
          name: typeof name === "string" ? name.trim().slice(0, 120) : "",
          callback: g.redirectUri || g.metadata?.callback || "",
          scope: g.scope,
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
        };
      }),
  );
}
