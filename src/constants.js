export const ADMIN_EMAIL = "nxthecuttingwala2026@gmail.com";
export const ADMIN_PASSWORD = "nxthecuttingwala2026";

export const COLLECTIONS = {
  USERS: "Users",
  BOOKINGS: "Bookings",
  QUEUE: "Queue",
  SALON_STATUS: "SalonStatus",
  SERVICES: "Services",
};

export const DEFAULT_SALON_STATUS = {
  isOpen: true,
  openHour: 9,
  closeHour: 21,
  lastResetDate: "",
  updatedAt: null,
};

export const DEFAULT_SERVICES = [
  { id: "haircut", name: "Haircut", durationMinutes: 25 },
  { id: "beard", name: "Beard", durationMinutes: 20 },
  { id: "hair_beard", name: "Hair + Beard", durationMinutes: 40 },
  { id: "face_cleanup", name: "Face Cleanup", durationMinutes: 20 },
  { id: "styling", name: "Styling", durationMinutes: 30 },
];

export const BOOKING_STATUSES = {
  WAITING: "waiting",
  IN_PROGRESS: "in_progress",
  COMPLETED: "completed",
  SKIPPED: "skipped",
  CANCELLED: "cancelled",
};

export const ACTIVE_STATUSES = [
  BOOKING_STATUSES.WAITING,
  BOOKING_STATUSES.IN_PROGRESS,
];

export const STATUS_STYLE = {
  waiting: "bg-amber-100 text-amber-800 border-amber-300",
  in_progress: "bg-sky-100 text-sky-800 border-sky-300",
  completed: "bg-emerald-100 text-emerald-800 border-emerald-300",
  skipped: "bg-rose-100 text-rose-800 border-rose-300",
  cancelled: "bg-zinc-100 text-zinc-700 border-zinc-300",
};

export const CUSTOMER_NAV = [
  { to: "/book", label: "Book" },
  { to: "/status", label: "My Booking" },
];

export const ADMIN_NAV = [
  { to: "/admin/dashboard", label: "Dashboard" },
  { to: "/admin/queue", label: "Queue" },
  { to: "/admin/salon", label: "Salon" },
];
