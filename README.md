# FixMate


## Purpose

FixMate is a full-stack, role-based platform for booking on-demand device and home appliance repairs. Finding a trustworthy repair technician is hard. Customers hand over a device with no idea what is happening to it, and they often pay before any work is done. Technicians, in turn, have no structured place to show their services and manage incoming jobs.

FixMate fixes both problems. Every job has a clear, trackable status, and the customer pays online only after the work is completed.

- **Customers** browse services, send repair requests, track each job, and pay after completion.
- **Technicians** list their repair services, accept or reject requests, and update job status.
- **Admins** approve services, manage users and roles, and monitor all bookings and payments.

## Live URL

https://fixmate-nasir.vercel.app/

## GitHub Repositories

| Repository | Link |
| ---------- | ---- |
| Client     | https://github.com/nasir-sarkar/fixmate-client |
| Server     | https://github.com/nasir-sarkar/fixmate-server |

## Admin Credentials

| Field          | Value               |
| -------------- | ------------------- |
| Admin Email    | `admin@fixmate.com` |
| Admin Password | `Admin@123`         |

## Test Accounts

| Role       | Email                 | Password       |
| ---------- | --------------------- | -------------- |
| Technician | `tanvir@fixmate.com`  | `Tech@1234`    |
| Customer   | `arif@fixmate.com`    | `Customer@123` |

## Key Features

### Authentication & Security
- Email and password sign up and sign in with BetterAuth (MongoDB adapter).
- Role selection at sign up (Customer or Technician). Admin can never be selected, and the server forces any other value to `customer`.
- Password validation: at least 6 characters, one uppercase and one lowercase letter.
- JWT verification with role-based Express middlewares: `verifyToken`, `verifyCustomer`, `verifyTechnician`, `verifyAdmin` (401 for missing or invalid token, 403 for wrong role).
- Protected dashboard routes. Logged-out users are redirected to sign in, and the page they wanted opens after login.

### Public Pages
- Sticky navbar with active-route highlight, a profile dropdown with role badge, and a mobile hamburger menu.
- Home page with a hero section, the 6 latest approved services, a "How FixMate Works" flow, and popular categories with trust points.
- Footer with quick links, categories, contact info, and social links (including the X logo).
- Custom loading skeletons, a 404 Not Found page, and an error boundary page.
- Dark and light theme toggle.

### Browse Services (Server-Side)
- Search by title or category, filter by category and service mode, and sort by price (low to high, high to low) or newest.
- Everything runs in MongoDB queries on the server, not in client-side `.filter()`.
- Server-side pagination with `.skip()` and `.limit()`, working together with search, filter and sort.
- Filters stay after reload, and category cards on Home open `/services?category=...` already filtered.
- Friendly empty states when nothing matches.

### Service Details & Repair Request
- Full service information with a technician summary (name, photo, area, bio).
- Request form (phone, address, preferred date, problem description) for logged-in customers only.
- Technicians and admins cannot request repairs. Logged-out users are sent to sign in and return afterwards.
- The server blocks duplicate active requests (requested, accepted or in-progress) for the same service by the same customer.

### Customer Dashboard
- Overview stats cards and charts.
- My Bookings with status and payment badges, a booking tracker, and cancel (with confirmation) only while the job is still `requested`.
- **Pay Now** appears only for `completed` and `unpaid` jobs.
- Payment history table.

### Technician Dashboard
- Overview stats cards and charts.
- Add Service form with service image upload through ImgBB. New services start as `pending`.
- My Services with full CRUD: edit (approval returns to `pending`), delete with confirmation, and an availability toggle.
- Manage Requests with only the valid action buttons per status, a status filter, and a final amount modal when marking a job completed.

### Admin Dashboard
- Overview stats cards and charts.
- Manage users and change roles (an admin cannot change their own role).
- Approve or reject services, with a filter by approval status.
- Read-only view of all bookings with a status filter.
- Transactions table with total revenue.

### Job Status Pipeline (Enforced on the Server)
- Only the technician who owns a job can update its status, and only one step forward at a time.
- Completing a job requires a final amount greater than 0.
- Every status change is stored in the booking's `statusHistory`.

### Stripe Payment (Test Mode)
- Pay-after-service model with Stripe Checkout, one payment per job.
- The server reads the amount from the database (never trusts the client) and creates the Checkout Session.
- Payment is saved through the success-page verification and also through a Stripe webhook, and the same payment is never saved twice.
- Payment success and cancel pages.

### Profile
- Every user can update name, phone, area, bio and profile photo (ImgBB).
- Email and role are read-only. Changes appear in the navbar and top bar without logging out.

### UI/UX
- Responsive layout for mobile, tablet and desktop with equal-height cards.
- Dashboard layout with a collapsible, role-based sidebar and a top bar.
- Toast notifications for auth, CRUD, status updates, payments and errors.
- Confirmation modals before delete, cancel and reject actions.
- Consistent status badge colors across all dashboards.

## NPM Packages Used

### Client (`fixmate-client`)

**Dependencies**

| Package | Use |
| --- | --- |
| `next` | React framework (App Router) |
| `react`, `react-dom` | UI library |
| `better-auth` | Authentication |
| `@better-auth/mongo-adapter` | BetterAuth MongoDB adapter |
| `mongodb` | MongoDB driver for the auth database |
| `@base-ui/react` | Unstyled UI primitives |
| `shadcn` | UI component tooling |
| `class-variance-authority` | Component style variants |
| `cn` | Class name helper |
| `lucide-react` | Icons |
| `next-themes` | Dark and light theme |
| `tw-animate-css` | Tailwind animations |
| `@fontsource-variable/archivo` | Archivo font |
| `@fontsource-variable/instrument-sans` | Instrument Sans font |

**Dev Dependencies**

`tailwindcss`, `@tailwindcss/postcss`, `typescript`, `@types/node`, `@types/react`, `@types/react-dom`, `eslint`, `eslint-config-next`, `prettier`, `prettier-plugin-tailwindcss`

### Server (`fixmate-server`)

| Package | Use |
| --- | --- |
| `express` | Web server and REST API |
| `mongodb` | MongoDB driver |
| `cors` | Cross-origin access control |
| `dotenv` | Environment variables |
| `jose` | JWT verification |
| `stripe` | Stripe Checkout and webhook |
