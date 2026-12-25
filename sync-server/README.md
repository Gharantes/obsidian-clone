# Sync service

A small [Cloudflare Worker](https://developers.cloudflare.com/workers/) that keeps your books in step between your
computers. It runs on your own Cloudflare account and stores everything in a private R2 bucket. It isn't tied to books,
so other apps can use it too, each under its own name.

## Set it up (once)

1. Create a free account at [cloudflare.com](https://dash.cloudflare.com/sign-up).
2. In the dashboard, open **R2** and turn it on. Cloudflare may ask for a payment card.
3. In this folder:

   ```sh
   npm install
   npm run setup
   ```

   It opens the browser to log in, publishes the service and prints its address and a key.
4. In the app, paste both in **Settings → Sync**. Add other computers from there: each gets its own key.

Run `npm run setup` again to update the service, or to get a new key when you've lost them all.

## Good to know

- Anyone with a key can read and change everything here. Remove a lost device in **Settings → Sync**.
- Traffic is encrypted, but the stored books aren't encrypted against Cloudflare itself.
- Stopping or deleting a book deletes its images here at the next sync. Images removed from a book that's still synced
  stay until then. R2 has 10 GB free; the dashboard shows how much is used.

## Develop

`npm test` runs the service locally against an empty in-memory bucket. The requests it answers are in
[worker.js](worker.js).
