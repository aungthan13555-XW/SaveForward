Finding Bot - Member Registration Fix

What changed
1. Telegram chat_member updates are handled for the configured Finding group. A member entering the group is registered; a member leaving or being kicked is removed from active detection. This requires the existing Telegram webhook to subscribe to the "chat_member" update type. Keep the existing webhook URL and include chat_member in allowed_updates when setting the webhook.
2. Existing new_chat_members and left_chat_member service-message handling remains as a fallback.
3. Normal group messages continue to refresh/register the sender as a current member.
4. Existing members from before the bot tracked membership cannot be enumerated by Telegram Bot API. An ADMIN_IDS admin can backfill each known legacy member from a private chat with the bot using:
   /register TELEGRAM_ID Name
   Example: /register 123456789 Alex
   To remove a member from active detection manually:
   /unregister TELEGRAM_ID
5. Every ID in Railway ADMIN_IDS is always exempt from the 09:30 No Effective report. Current Telegram group administrators are also exempt when getChatAdministrators succeeds.
6. Existing forwarding history, cancellation workflow, overtime logic, scheduler, and data file format are retained.

Important deployment notes
- No new Railway environment variables are required.
- Keep BOT_TOKEN, GROUP_ID, ADMIN_IDS and the existing persistence/attendance variables as currently configured.
- ADMIN_IDS must contain comma-separated Telegram numeric user IDs, e.g. 12345678,23456789.
- Keep the Railway Volume mounted at /data and preserve the current DATA_FILE / volume configuration so active_members and history persist.
- For automatic join/leave events, the Telegram webhook must include "chat_member" in allowed_updates. If not enabled, the existing service-message join/leave fallback and normal-message registration still work, but chat_member status events will not be delivered.


WEEKLY COUNT ADDITION:
Group forward notifications now show "This Week" immediately below "Today". The weekly total is per user, Monday-Sunday in Asia/Yangon time, calculated from persistent history and excludes cancelled forwards. Cancellation message updates also recalculate and display the weekly total. Existing notification fields and other behavior are preserved.
