# Pottery order tracker

Customers visit `/` and enter their order code. Staff use `/staff.html`.

## Deploy on Render
1. Push this folder to GitHub.
2. Render: New > Web Service > pick the repo. Build command `npm install`, start command `npm start`.
3. Environment variables:
   - `ADMIN_PASSWORD` (required): the staff password.
   - `DATABASE_URL` (required): the connection string of your Postgres database. On Render, create a PostgreSQL service and copy its Internal Database URL. The table is created automatically.
   - `DATABASE_SSL` (optional): set to `false` only if your database doesn't use SSL.
   - `RESEND_API_KEY` and `EMAIL_FROM` (optional): enables the "ready for pickup" email via resend.com.
