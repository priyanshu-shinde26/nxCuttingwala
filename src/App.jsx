import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  BrowserRouter,
  Navigate,
  NavLink,
  Route,
  Routes,
} from "react-router-dom";
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
} from "firebase/auth";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { auth, db, firebaseConfigError } from "./firebase";
import {
  ACTIVE_STATUSES,
  ADMIN_EMAIL,
  ADMIN_NAV,
  ADMIN_PASSWORD,
  BOOKING_STATUSES,
  COLLECTIONS,
  CUSTOMER_NAV,
  DEFAULT_SALON_STATUS,
  DEFAULT_SERVICES,
  STATUS_STYLE,
} from "./constants";

const SalonContext = createContext(null);

function pad2(value) {
  return String(value).padStart(2, "0");
}

function getDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function getMinutesNow() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function to12HourLabel(minutes) {
  const total = Math.max(0, Number(minutes) || 0);
  const hours24 = Math.floor(total / 60) % 24;
  const mins = total % 60;
  const suffix = hours24 >= 12 ? "PM" : "AM";
  const hours12 = hours24 % 12 || 12;
  return `${hours12}:${pad2(mins)} ${suffix}`;
}

function parse12HourLabel(label) {
  if (!label) return null;
  const match = String(label)
    .trim()
    .match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return null;
  const rawHour = Number(match[1]);
  const minute = Number(match[2]);
  const amPm = match[3].toUpperCase();
  if (rawHour < 1 || rawHour > 12 || minute < 0 || minute > 59) return null;
  const hour = rawHour % 12 + (amPm === "PM" ? 12 : 0);
  return hour * 60 + minute;
}

function statusLabel(status) {
  return String(status || "waiting").replace("_", " ");
}

function sortByQueueOrder(a, b) {
  const aMinutes = Number(a.bookingMinutes ?? 0);
  const bMinutes = Number(b.bookingMinutes ?? 0);
  if (aMinutes !== bMinutes) return aMinutes - bMinutes;
  const aCreated = a.createdAt?.seconds || 0;
  const bCreated = b.createdAt?.seconds || 0;
  return aCreated - bCreated;
}

function generateTimeSlots(openHour, closeHour, stepMinutes = 30) {
  const safeOpen = Number(openHour);
  const safeClose = Number(closeHour);
  if (!Number.isFinite(safeOpen) || !Number.isFinite(safeClose)) return [];
  if (safeOpen >= safeClose) return [];
  const slots = [];
  for (let minutes = safeOpen * 60; minutes < safeClose * 60; minutes += stepMinutes) {
    slots.push(to12HourLabel(minutes));
  }
  return slots;
}

function useSalon() {
  const context = useContext(SalonContext);
  if (!context) throw new Error("useSalon must be used inside SalonProvider");
  return context;
}

export default function App() {
  if (firebaseConfigError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-100 px-4">
        <div className="w-full max-w-md rounded-2xl border border-rose-300 bg-rose-50 p-5">
          <h1 className="text-xl font-black text-rose-800">Firebase Configuration Missing</h1>
          <p className="mt-2 text-sm text-rose-700">{firebaseConfigError}</p>
          <p className="mt-2 text-xs text-rose-600">
            Update `.env` values and restart `npm run dev`.
          </p>
        </div>
      </div>
    );
  }

  return (
    <BrowserRouter>
      <SalonProvider>
        <AppRoutes />
      </SalonProvider>
    </BrowserRouter>
  );
}

function SalonProvider({ children }) {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [dateKey, setDateKey] = useState(getDateKey());
  const [services, setServices] = useState(DEFAULT_SERVICES);
  const [salonStatus, setSalonStatus] = useState(DEFAULT_SALON_STATUS);
  const [todayBookings, setTodayBookings] = useState([]);
  const [loadingAction, setLoadingAction] = useState(false);
  const [notice, setNotice] = useState({ type: "", message: "" });

  const isAdmin = useMemo(() => {
    return user?.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  }, [user]);

  const setError = useCallback((message) => {
    setNotice({ type: "error", message });
  }, []);

  const setSuccess = useCallback((message) => {
    setNotice({ type: "success", message });
  }, []);

  const clearNotice = useCallback(() => {
    setNotice({ type: "", message: "" });
  }, []);

  const upsertUserDoc = useCallback(async (authUser, data = {}) => {
    const role =
      authUser.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase() ? "admin" : "customer";
    await setDoc(
      doc(db, COLLECTIONS.USERS, authUser.uid),
      {
        uid: authUser.uid,
        email: authUser.email || "",
        name: data.name || authUser.displayName || data.emailName || "Customer",
        role,
        updatedAt: serverTimestamp(),
        ...data,
      },
      { merge: true },
    );
  }, []);

  const loadBookingsByDate = useCallback(async (forDate) => {
    const snap = await getDocs(
      query(collection(db, COLLECTIONS.BOOKINGS), where("date", "==", forDate)),
    );
    const rows = snap.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    rows.sort(sortByQueueOrder);
    return rows;
  }, []);

  const rebuildQueue = useCallback(
    async (forDate, providedRows) => {
      const rows = providedRows ?? (await loadBookingsByDate(forDate));
      const activeRows = rows
        .filter((booking) => ACTIVE_STATUSES.includes(booking.status))
        .sort(sortByQueueOrder);

      const batch = writeBatch(db);
      let runningId = null;
      let runningQueueNumber = null;

      if (activeRows.length > 0) {
        let runningBooking = activeRows.find(
          (booking) => booking.status === BOOKING_STATUSES.IN_PROGRESS,
        );
        if (!runningBooking) runningBooking = activeRows[0];

        runningId = runningBooking.id;
        let pointerMinutes = Math.max(activeRows[0].bookingMinutes || 0, getMinutesNow());

        activeRows.forEach((booking, index) => {
          pointerMinutes = Math.max(pointerMinutes, Number(booking.bookingMinutes || 0));
          const queueNumber = index + 1;
          const nextStatus =
            booking.id === runningBooking.id
              ? BOOKING_STATUSES.IN_PROGRESS
              : BOOKING_STATUSES.WAITING;

          batch.update(doc(db, COLLECTIONS.BOOKINGS, booking.id), {
            queueNumber,
            status: nextStatus,
            estimatedTurnMinutes: pointerMinutes,
            updatedAt: serverTimestamp(),
          });

          if (booking.id === runningBooking.id) runningQueueNumber = queueNumber;
          pointerMinutes += Number(booking.serviceDurationMinutes || 20);
        });
      }

      batch.set(
        doc(db, COLLECTIONS.QUEUE, forDate),
        {
          date: forDate,
          currentRunningBookingId: runningId,
          currentRunningQueueNumber: runningQueueNumber,
          totalActive: activeRows.length,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      await batch.commit();
    },
    [loadBookingsByDate],
  );

  const resetDailyQueue = useCallback(
    async (targetDate = getDateKey()) => {
      if (!isAdmin) return;

      const bookingsSnap = await getDocs(collection(db, COLLECTIONS.BOOKINGS));
      const batch = writeBatch(db);
      const userIdsToClear = new Set();

      bookingsSnap.docs.forEach((entry) => {
        const booking = entry.data();
        const isPastActive =
          booking.date !== targetDate && ACTIVE_STATUSES.includes(booking.status);
        if (!isPastActive) return;

        batch.update(doc(db, COLLECTIONS.BOOKINGS, entry.id), {
          status: BOOKING_STATUSES.SKIPPED,
          updatedAt: serverTimestamp(),
        });

        if (booking.userId) userIdsToClear.add(booking.userId);
      });

      userIdsToClear.forEach((uid) => {
        batch.set(
          doc(db, COLLECTIONS.USERS, uid),
          { activeBookingId: null, updatedAt: serverTimestamp() },
          { merge: true },
        );
      });

      batch.set(
        doc(db, COLLECTIONS.QUEUE, targetDate),
        {
          date: targetDate,
          currentRunningBookingId: null,
          currentRunningQueueNumber: null,
          totalActive: 0,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      batch.set(
        doc(db, COLLECTIONS.SALON_STATUS, "main"),
        { lastResetDate: targetDate, updatedAt: serverTimestamp() },
        { merge: true },
      );

      await batch.commit();
    },
    [isAdmin],
  );

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!user) {
      setProfile(null);
      return undefined;
    }

    const userRef = doc(db, COLLECTIONS.USERS, user.uid);
    const unsubscribe = onSnapshot(userRef, async (snap) => {
      if (snap.exists()) {
        setProfile(snap.data());
        return;
      }
      await upsertUserDoc(user, { name: user.email?.split("@")[0] || "Customer" });
    });

    return () => unsubscribe();
  }, [user, upsertUserDoc]);

  useEffect(() => {
    const statusRef = doc(db, COLLECTIONS.SALON_STATUS, "main");
    const unsubscribe = onSnapshot(statusRef, async (snap) => {
      if (!snap.exists()) {
        setSalonStatus(DEFAULT_SALON_STATUS);
        if (isAdmin) {
          await setDoc(
            statusRef,
            {
              ...DEFAULT_SALON_STATUS,
              lastResetDate: getDateKey(),
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );
        }
        return;
      }
      setSalonStatus({ ...DEFAULT_SALON_STATUS, ...snap.data() });
    });
    return () => unsubscribe();
  }, [isAdmin]);

  useEffect(() => {
    const servicesRef = collection(db, COLLECTIONS.SERVICES);
    const unsubscribe = onSnapshot(servicesRef, async (snap) => {
      if (snap.empty) {
        setServices(DEFAULT_SERVICES);
        if (isAdmin) {
          const batch = writeBatch(db);
          DEFAULT_SERVICES.forEach((service) => {
            batch.set(doc(db, COLLECTIONS.SERVICES, service.id), service, { merge: true });
          });
          await batch.commit();
        }
        return;
      }

      const rows = snap.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
      rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      setServices(rows);
    });

    return () => unsubscribe();
  }, [isAdmin]);

  useEffect(() => {
    const timer = setInterval(() => {
      setDateKey(getDateKey());
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!user) {
      setTodayBookings([]);
      return undefined;
    }

    const unsubscribe = onSnapshot(
      query(collection(db, COLLECTIONS.BOOKINGS), where("date", "==", dateKey)),
      (snap) => {
        const rows = snap.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
        rows.sort(sortByQueueOrder);
        setTodayBookings(rows);
      },
    );
    return () => unsubscribe();
  }, [dateKey, user]);

  useEffect(() => {
    if (!isAdmin) return;
    if (salonStatus.lastResetDate === dateKey) return;
    resetDailyQueue(dateKey).catch((error) => {
      setError(error.message || "Unable to run daily reset.");
    });
  }, [dateKey, isAdmin, resetDailyQueue, salonStatus.lastResetDate, setError]);

  const isSalonOpenForBooking = useMemo(() => {
    if (!salonStatus.isOpen) return false;
    const nowHour = new Date().getHours();
    return nowHour >= Number(salonStatus.openHour) && nowHour < Number(salonStatus.closeHour);
  }, [salonStatus.closeHour, salonStatus.isOpen, salonStatus.openHour]);

  const slots = useMemo(
    () => generateTimeSlots(salonStatus.openHour, salonStatus.closeHour),
    [salonStatus.closeHour, salonStatus.openHour],
  );

  const activeQueue = useMemo(
    () => todayBookings.filter((booking) => ACTIVE_STATUSES.includes(booking.status)).sort(sortByQueueOrder),
    [todayBookings],
  );

  const runningBooking = useMemo(
    () => todayBookings.find((booking) => booking.status === BOOKING_STATUSES.IN_PROGRESS) || null,
    [todayBookings],
  );

  const myActiveBooking = useMemo(() => {
    if (!user || isAdmin) return null;
    return (
      todayBookings
        .filter(
          (booking) => booking.userId === user.uid && ACTIVE_STATUSES.includes(booking.status),
        )
        .sort(sortByQueueOrder)[0] || null
    );
  }, [isAdmin, todayBookings, user]);

  const myTodayBookings = useMemo(() => {
    if (!user || isAdmin) return [];
    return todayBookings
      .filter((booking) => booking.userId === user.uid)
      .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
  }, [isAdmin, todayBookings, user]);

  const customerSignUp = useCallback(
    async ({ name, email, password }) => {
      setLoadingAction(true);
      clearNotice();
      try {
        const credential = await createUserWithEmailAndPassword(auth, email, password);
        await upsertUserDoc(credential.user, { name: name.trim(), activeBookingId: null });
        setSuccess("Account created. You are now signed in.");
      } catch (error) {
        setError(error.message || "Signup failed.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, setError, setSuccess, upsertUserDoc],
  );

  const customerSignIn = useCallback(
    async ({ email, password }) => {
      setLoadingAction(true);
      clearNotice();
      try {
        const credential = await signInWithEmailAndPassword(auth, email, password);
        await upsertUserDoc(credential.user, {
          name: credential.user.email?.split("@")[0] || "Customer",
        });
        setSuccess("Signed in successfully.");
      } catch (error) {
        setError(error.message || "Sign in failed.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, setError, setSuccess, upsertUserDoc],
  );

  const customerSignInWithGoogle = useCallback(async () => {
    setLoadingAction(true);
    clearNotice();
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const credential = await signInWithPopup(auth, provider);
      const email = credential.user.email?.toLowerCase() || "";

      if (email === ADMIN_EMAIL.toLowerCase()) {
        await signOut(auth);
        throw new Error("Admin account must use Admin Login.");
      }

      await upsertUserDoc(credential.user, {
        name: credential.user.displayName || credential.user.email?.split("@")[0] || "Customer",
        role: "customer",
      });
      setSuccess("Signed in with Google.");
    } catch (error) {
      if (error.code === "auth/popup-blocked") {
        setError("Popup blocked by browser. Allow popups and try again.");
        return;
      }
      if (error.code === "auth/operation-not-allowed") {
        setError("Enable Google provider in Firebase Authentication.");
        return;
      }
      if (error.code === "auth/unauthorized-domain") {
        setError("Add this domain in Firebase Auth Authorized domains.");
        return;
      }
      setError(error.message || "Google sign-in failed.");
    } finally {
      setLoadingAction(false);
    }
  }, [clearNotice, setError, setSuccess, upsertUserDoc]);

  const adminSignIn = useCallback(
    async ({ email, password }) => {
      setLoadingAction(true);
      clearNotice();
      try {
        if (email.trim().toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
          throw new Error("Only configured admin email can access admin panel.");
        }
        if (password !== ADMIN_PASSWORD) {
          throw new Error("Invalid admin credentials.");
        }

        const credential = await signInWithEmailAndPassword(auth, email, password);
        if (credential.user.email?.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
          await signOut(auth);
          throw new Error("Admin access denied.");
        }

        await upsertUserDoc(credential.user, { role: "admin" });
        setSuccess("Admin login successful.");
      } catch (error) {
        setError(error.message || "Admin login failed.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, setError, setSuccess, upsertUserDoc],
  );

  const logout = useCallback(async () => {
    setLoadingAction(true);
    try {
      await signOut(auth);
      clearNotice();
    } catch (error) {
      setError(error.message || "Logout failed.");
    } finally {
      setLoadingAction(false);
    }
  }, [clearNotice, setError]);

  const createBooking = useCallback(
    async ({ serviceId, timeLabel }) => {
      if (!user) return;
      if (isAdmin) {
        setError("Admin account cannot create customer bookings.");
        return;
      }
      if (!isSalonOpenForBooking) {
        setError("Salon is currently closed. Booking is blocked.");
        return;
      }

      const bookingMinutes = parse12HourLabel(timeLabel);
      if (bookingMinutes === null) {
        setError("Please select a valid time slot.");
        return;
      }

      setLoadingAction(true);
      clearNotice();
      try {
        const service =
          services.find((item) => item.id === serviceId) ||
          DEFAULT_SERVICES.find((item) => item.id === serviceId) ||
          DEFAULT_SERVICES[0];

        const rows = await loadBookingsByDate(dateKey);
        const activeRows = rows.filter((booking) => ACTIVE_STATUSES.includes(booking.status));

        const activeForUser = activeRows.find((booking) => booking.userId === user.uid);
        if (activeForUser) {
          throw new Error("Only one active booking is allowed per customer.");
        }

        const slotTaken = activeRows.some(
          (booking) => Number(booking.bookingMinutes) === Number(bookingMinutes),
        );
        if (slotTaken) {
          throw new Error("Selected slot is already booked.");
        }

        const createdRef = await addDoc(collection(db, COLLECTIONS.BOOKINGS), {
          userId: user.uid,
          customerName: profile?.name || user.email?.split("@")[0] || "Customer",
          customerEmail: user.email || "",
          serviceId: service.id,
          serviceType: service.name,
          serviceDurationMinutes: Number(service.durationMinutes || 20),
          bookingTime: to12HourLabel(bookingMinutes),
          bookingMinutes,
          queueNumber: 0,
          estimatedTurnMinutes: bookingMinutes,
          status: BOOKING_STATUSES.WAITING,
          date: dateKey,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        await setDoc(
          doc(db, COLLECTIONS.USERS, user.uid),
          { activeBookingId: createdRef.id, updatedAt: serverTimestamp() },
          { merge: true },
        );

        await rebuildQueue(dateKey);
        setSuccess("Booking created successfully.");
      } catch (error) {
        setError(error.message || "Unable to create booking.");
      } finally {
        setLoadingAction(false);
      }
    },
    [
      clearNotice,
      dateKey,
      isAdmin,
      isSalonOpenForBooking,
      loadBookingsByDate,
      profile?.name,
      rebuildQueue,
      services,
      setError,
      setSuccess,
      user,
    ],
  );

  const cancelBooking = useCallback(
    async (bookingId) => {
      if (!user) return;
      setLoadingAction(true);
      clearNotice();
      try {
        const bookingRef = doc(db, COLLECTIONS.BOOKINGS, bookingId);
        const bookingSnap = await getDoc(bookingRef);
        if (!bookingSnap.exists()) throw new Error("Booking not found.");

        const booking = bookingSnap.data();
        if (booking.userId !== user.uid && !isAdmin) {
          throw new Error("You are not allowed to cancel this booking.");
        }
        if (booking.status !== BOOKING_STATUSES.WAITING) {
          throw new Error("Only waiting bookings can be cancelled.");
        }

        await updateDoc(bookingRef, {
          status: BOOKING_STATUSES.CANCELLED,
          updatedAt: serverTimestamp(),
        });

        if (booking.userId) {
          await setDoc(
            doc(db, COLLECTIONS.USERS, booking.userId),
            { activeBookingId: null, updatedAt: serverTimestamp() },
            { merge: true },
          );
        }

        await rebuildQueue(booking.date);
        setSuccess("Booking cancelled.");
      } catch (error) {
        setError(error.message || "Cancel failed.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, isAdmin, rebuildQueue, setError, setSuccess, user],
  );

  const adminUpdateBookingStatus = useCallback(
    async (bookingId, nextStatus) => {
      if (!isAdmin) {
        setError("Admin access required.");
        return;
      }

      setLoadingAction(true);
      clearNotice();
      try {
        const allowed = [
          BOOKING_STATUSES.WAITING,
          BOOKING_STATUSES.IN_PROGRESS,
          BOOKING_STATUSES.COMPLETED,
          BOOKING_STATUSES.SKIPPED,
        ];
        if (!allowed.includes(nextStatus)) throw new Error("Invalid status.");

        const bookingRef = doc(db, COLLECTIONS.BOOKINGS, bookingId);
        const bookingSnap = await getDoc(bookingRef);
        if (!bookingSnap.exists()) throw new Error("Booking not found.");
        const booking = bookingSnap.data();

        if (nextStatus === BOOKING_STATUSES.IN_PROGRESS) {
          const rows = await loadBookingsByDate(booking.date);
          const batch = writeBatch(db);

          rows.forEach((row) => {
            if (!ACTIVE_STATUSES.includes(row.status)) return;
            const next = row.id === bookingId ? BOOKING_STATUSES.IN_PROGRESS : BOOKING_STATUSES.WAITING;
            batch.update(doc(db, COLLECTIONS.BOOKINGS, row.id), {
              status: next,
              updatedAt: serverTimestamp(),
            });
          });

          await batch.commit();
        } else {
          await updateDoc(bookingRef, { status: nextStatus, updatedAt: serverTimestamp() });
        }

        if (
          [BOOKING_STATUSES.COMPLETED, BOOKING_STATUSES.SKIPPED].includes(nextStatus) &&
          booking.userId
        ) {
          await setDoc(
            doc(db, COLLECTIONS.USERS, booking.userId),
            { activeBookingId: null, updatedAt: serverTimestamp() },
            { merge: true },
          );
        }

        await rebuildQueue(booking.date);
        setSuccess(`Status updated to ${statusLabel(nextStatus)}.`);
      } catch (error) {
        setError(error.message || "Unable to update status.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, isAdmin, loadBookingsByDate, rebuildQueue, setError, setSuccess],
  );

  const setSalonOpen = useCallback(
    async (nextOpen) => {
      if (!isAdmin) return;
      setLoadingAction(true);
      clearNotice();
      try {
        await setDoc(
          doc(db, COLLECTIONS.SALON_STATUS, "main"),
          { isOpen: Boolean(nextOpen), updatedAt: serverTimestamp() },
          { merge: true },
        );
        setSuccess(`Salon marked ${nextOpen ? "Open" : "Closed"}.`);
      } catch (error) {
        setError(error.message || "Unable to update salon status.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, isAdmin, setError, setSuccess],
  );

  const saveSalonHours = useCallback(
    async ({ openHour, closeHour }) => {
      if (!isAdmin) return;
      const safeOpen = Number(openHour);
      const safeClose = Number(closeHour);
      if (!Number.isFinite(safeOpen) || !Number.isFinite(safeClose) || safeOpen >= safeClose) {
        setError("Invalid working hours.");
        return;
      }

      setLoadingAction(true);
      clearNotice();
      try {
        await setDoc(
          doc(db, COLLECTIONS.SALON_STATUS, "main"),
          { openHour: safeOpen, closeHour: safeClose, updatedAt: serverTimestamp() },
          { merge: true },
        );
        setSuccess("Salon working hours updated.");
      } catch (error) {
        setError(error.message || "Unable to save working hours.");
      } finally {
        setLoadingAction(false);
      }
    },
    [clearNotice, isAdmin, setError, setSuccess],
  );

  const value = useMemo(
    () => ({
      authReady,
      user,
      profile,
      isAdmin,
      dateKey,
      services,
      salonStatus,
      slots,
      todayBookings,
      activeQueue,
      runningBooking,
      myActiveBooking,
      myTodayBookings,
      loadingAction,
      notice,
      setNotice,
      clearNotice,
      customerSignUp,
      customerSignIn,
      customerSignInWithGoogle,
      adminSignIn,
      logout,
      createBooking,
      cancelBooking,
      adminUpdateBookingStatus,
      setSalonOpen,
      saveSalonHours,
      resetDailyQueue,
      isSalonOpenForBooking,
    }),
    [
      activeQueue,
      adminSignIn,
      adminUpdateBookingStatus,
      authReady,
      cancelBooking,
      clearNotice,
      createBooking,
      customerSignIn,
      customerSignInWithGoogle,
      customerSignUp,
      dateKey,
      isAdmin,
      isSalonOpenForBooking,
      loadingAction,
      logout,
      myActiveBooking,
      myTodayBookings,
      notice,
      profile,
      resetDailyQueue,
      runningBooking,
      salonStatus,
      saveSalonHours,
      services,
      setSalonOpen,
      slots,
      todayBookings,
      user,
    ],
  );

  return <SalonContext.Provider value={value}>{children}</SalonContext.Provider>;
}

function AppRoutes() {
  const { authReady, user, isAdmin, notice, clearNotice } = useSalon();

  if (!authReady) {
    return <LoadingScreen />;
  }

  return (
    <div className="min-h-screen bg-stone-100 pb-20">
      {notice.message && (
        <div className="sticky top-0 z-40 px-4 pt-3">
          <div
            className={`mx-auto w-full max-w-5xl rounded-xl border px-4 py-3 text-sm ${
              notice.type === "error"
                ? "border-rose-300 bg-rose-100 text-rose-800"
                : "border-emerald-300 bg-emerald-100 text-emerald-800"
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <span>{notice.message}</span>
              <button
                onClick={clearNotice}
                className="rounded-md bg-black/10 px-2 py-1 text-xs font-semibold"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      <Routes>
        <Route
          path="/"
          element={<Navigate to={!user ? "/login" : isAdmin ? "/admin/dashboard" : "/book"} replace />}
        />
        <Route path="/login" element={<CustomerLoginPage />} />
        <Route path="/admin/login" element={<AdminLoginPage />} />

        <Route path="/book" element={<CustomerRoute><BookAppointmentPage /></CustomerRoute>} />
        <Route path="/status" element={<CustomerRoute><MyBookingStatusPage /></CustomerRoute>} />

        <Route
          path="/admin/dashboard"
          element={<AdminRoute><AdminDashboardPage /></AdminRoute>}
        />
        <Route path="/admin/queue" element={<AdminRoute><QueueManagementPage /></AdminRoute>} />
        <Route path="/admin/salon" element={<AdminRoute><SalonControlPage /></AdminRoute>} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}

function LoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-stone-100">
      <div className="h-14 w-14 animate-spin rounded-full border-4 border-stone-300 border-t-amber-600" />
    </div>
  );
}

function CustomerRoute({ children }) {
  const { user, isAdmin } = useSalon();
  if (!user) return <Navigate to="/login" replace />;
  if (isAdmin) return <Navigate to="/admin/dashboard" replace />;
  return <CustomerLayout>{children}</CustomerLayout>;
}

function AdminRoute({ children }) {
  const { user, isAdmin } = useSalon();
  if (!user) return <Navigate to="/admin/login" replace />;
  if (!isAdmin) return <Navigate to="/book" replace />;
  return <AdminLayout>{children}</AdminLayout>;
}

function CustomerLayout({ children }) {
  const { logout, salonStatus, isSalonOpenForBooking, loadingAction } = useSalon();
  return (
    <>
      <header className="sticky top-0 z-30 border-b border-stone-200 bg-white px-4 py-3">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between">
          <div>
            <p
              className={`text-xs font-semibold uppercase tracking-wide ${
                isSalonOpenForBooking ? "text-emerald-700" : "text-rose-700"
              }`}
            >
              {isSalonOpenForBooking ? "Salon Open" : "Salon Closed"}
            </p>
            <h1 className="text-lg font-black text-stone-900">Salon Queue App</h1>
          </div>
          <button
            onClick={logout}
            disabled={loadingAction}
            className="rounded-xl border border-stone-300 px-3 py-2 text-sm font-semibold"
          >
            Logout
          </button>
        </div>
        <p className="mx-auto mt-1 w-full max-w-5xl text-xs text-stone-500">
          Working Hours: {salonStatus.openHour}:00 - {salonStatus.closeHour}:00
        </p>
      </header>

      <main className="mx-auto w-full max-w-5xl px-4 py-4">{children}</main>

      <BottomNav links={CUSTOMER_NAV} />
    </>
  );
}

function AdminLayout({ children }) {
  const { logout, loadingAction } = useSalon();
  return (
    <>
      <header className="sticky top-0 z-30 border-b border-stone-200 bg-white px-4 py-3">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-sky-700">Admin Panel</p>
            <h1 className="text-lg font-black text-stone-900">Salon Queue Management</h1>
          </div>
          <button
            onClick={logout}
            disabled={loadingAction}
            className="rounded-xl border border-stone-300 px-3 py-2 text-sm font-semibold"
          >
            Logout
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl px-4 py-4">{children}</main>
      <BottomNav links={ADMIN_NAV} />
    </>
  );
}

function BottomNav({ links }) {
  return (
    <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-stone-200 bg-white">
      <div
        className="mx-auto grid w-full max-w-md gap-1 p-2"
        style={{ gridTemplateColumns: `repeat(${links.length}, minmax(0, 1fr))` }}
      >
        {links.map((link) => (
          <NavLink
            key={link.to}
            to={link.to}
            className={({ isActive }) =>
              `rounded-xl py-3 text-center text-sm font-bold ${
                isActive ? "bg-stone-900 text-white" : "bg-stone-100 text-stone-600"
              }`
            }
          >
            {link.label}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}

function CustomerLoginPage() {
  const {
    user,
    isAdmin,
    customerSignIn,
    customerSignUp,
    customerSignInWithGoogle,
    loadingAction,
  } = useSalon();
  const [mode, setMode] = useState("signin");
  const [form, setForm] = useState({ name: "", email: "", password: "", confirm: "" });

  if (user) {
    return <Navigate to={isAdmin ? "/admin/dashboard" : "/book"} replace />;
  }

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  async function submit(event) {
    event.preventDefault();
    if (mode === "signup") {
      if (!form.name.trim()) return;
      if (form.password !== form.confirm) return;
      await customerSignUp({
        name: form.name,
        email: form.email,
        password: form.password,
      });
      return;
    }

    await customerSignIn({ email: form.email, password: form.password });
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-stone-950 to-stone-800 px-4 py-8">
      <div className="mx-auto w-full max-w-md rounded-3xl bg-stone-100 p-5 shadow-2xl">
        <h1 className="text-2xl font-black text-stone-900">Salon Queue & Appointments</h1>
        <p className="mt-1 text-sm text-stone-600">Customer email/password login</p>

        <button
          onClick={customerSignInWithGoogle}
          disabled={loadingAction}
          className="mt-4 w-full rounded-xl bg-amber-600 px-4 py-3 text-base font-bold text-white disabled:opacity-60"
        >
          Continue with Google
        </button>

        <p className="mt-3 text-center text-xs font-semibold uppercase tracking-wide text-stone-500">
          or continue with email
        </p>

        <div className="mt-5 grid grid-cols-2 rounded-xl bg-stone-200 p-1">
          <button
            onClick={() => setMode("signin")}
            className={`rounded-lg py-2 text-sm font-semibold ${
              mode === "signin" ? "bg-white text-stone-900" : "text-stone-600"
            }`}
          >
            Sign In
          </button>
          <button
            onClick={() => setMode("signup")}
            className={`rounded-lg py-2 text-sm font-semibold ${
              mode === "signup" ? "bg-white text-stone-900" : "text-stone-600"
            }`}
          >
            Sign Up
          </button>
        </div>

        <form onSubmit={submit} className="mt-4 rounded-2xl bg-white p-4 shadow-sm">
          {mode === "signup" && (
            <>
              <label className="text-sm font-medium text-stone-700">Full Name</label>
              <input
                value={form.name}
                onChange={(e) => updateField("name", e.target.value)}
                className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
                required
              />
            </>
          )}

          <label className="mt-3 block text-sm font-medium text-stone-700">Email</label>
          <input
            type="email"
            value={form.email}
            onChange={(e) => updateField("email", e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
            required
          />

          <label className="mt-3 block text-sm font-medium text-stone-700">Password</label>
          <input
            type="password"
            value={form.password}
            onChange={(e) => updateField("password", e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
            required
          />

          {mode === "signup" && (
            <>
              <label className="mt-3 block text-sm font-medium text-stone-700">Confirm Password</label>
              <input
                type="password"
                value={form.confirm}
                onChange={(e) => updateField("confirm", e.target.value)}
                className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
                required
              />
            </>
          )}

          <button
            disabled={loadingAction}
            type="submit"
            className="mt-4 w-full rounded-xl bg-stone-900 px-4 py-3 text-base font-bold text-white"
          >
            {mode === "signup" ? "Create Account" : "Sign In"}
          </button>
        </form>

        <NavLink
          to="/admin/login"
          className="mt-4 block rounded-xl bg-amber-600 px-4 py-3 text-center text-sm font-bold text-white"
        >
          Admin Login
        </NavLink>
      </div>
    </div>
  );
}

function AdminLoginPage() {
  const { user, isAdmin, adminSignIn, loadingAction } = useSalon();
  const [email, setEmail] = useState(ADMIN_EMAIL);
  const [password, setPassword] = useState(ADMIN_PASSWORD);

  if (user && isAdmin) return <Navigate to="/admin/dashboard" replace />;
  if (user && !isAdmin) return <Navigate to="/book" replace />;

  async function submit(event) {
    event.preventDefault();
    await adminSignIn({ email, password });
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-stone-950 to-stone-800 px-4 py-8">
      <div className="mx-auto w-full max-w-md rounded-3xl bg-stone-100 p-5 shadow-2xl">
        <h1 className="text-2xl font-black text-stone-900">Admin Login</h1>
        <p className="mt-1 text-sm text-stone-600">Restricted to configured admin only</p>

        <form onSubmit={submit} className="mt-4 rounded-2xl bg-white p-4 shadow-sm">
          <label className="text-sm font-medium text-stone-700">Admin Email</label>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
            required
          />

          <label className="mt-3 block text-sm font-medium text-stone-700">Password</label>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-3"
            required
          />

          <button
            disabled={loadingAction}
            type="submit"
            className="mt-4 w-full rounded-xl bg-stone-900 px-4 py-3 text-base font-bold text-white"
          >
            Login to Admin Panel
          </button>
        </form>

        <NavLink to="/login" className="mt-4 block text-center text-sm font-semibold text-stone-100">
          Back to Customer Login
        </NavLink>
      </div>
    </div>
  );
}

function BookAppointmentPage() {
  const {
    activeQueue,
    createBooking,
    dateKey,
    isSalonOpenForBooking,
    loadingAction,
    myActiveBooking,
    runningBooking,
    services,
    slots,
  } = useSalon();
  const [serviceId, setServiceId] = useState(services[0]?.id || DEFAULT_SERVICES[0].id);
  const [timeLabel, setTimeLabel] = useState(slots[0] || "");
  const selectedServiceId = services.some((service) => service.id === serviceId)
    ? serviceId
    : services[0]?.id || DEFAULT_SERVICES[0].id;
  const selectedTimeLabel =
    timeLabel && slots.includes(timeLabel) ? timeLabel : slots[0] || "";

  async function submit(event) {
    event.preventDefault();
    await createBooking({ serviceId: selectedServiceId, timeLabel: selectedTimeLabel });
  }

  return (
    <section className="grid gap-4 md:grid-cols-3">
      <div className="md:col-span-2 rounded-2xl bg-white p-4 shadow-sm">
        <h2 className="text-xl font-bold text-stone-900">Book Appointment</h2>
        <p className="mt-1 text-sm text-stone-500">Date: {dateKey}</p>

        {myActiveBooking && (
          <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3">
            <p className="text-sm font-semibold text-amber-800">
              You already have an active booking at {myActiveBooking.bookingTime}.
            </p>
          </div>
        )}

        <form onSubmit={submit} className="mt-4 space-y-3">
          <div>
            <label className="text-sm font-medium text-stone-700">Service Type</label>
            <select
              value={selectedServiceId}
              onChange={(e) => setServiceId(e.target.value)}
              className="mt-1 w-full rounded-xl border border-stone-300 bg-white px-3 py-3"
            >
              {services.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name} ({service.durationMinutes} min)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-sm font-medium text-stone-700">Time Slot (12-Hour)</label>
            <select
              value={selectedTimeLabel}
              onChange={(e) => setTimeLabel(e.target.value)}
              className="mt-1 w-full rounded-xl border border-stone-300 bg-white px-3 py-3"
            >
              {slots.map((slot) => (
                <option key={slot} value={slot}>
                  {slot}
                </option>
              ))}
            </select>
          </div>

          <button
            type="submit"
            disabled={
              loadingAction ||
              !isSalonOpenForBooking ||
              !!myActiveBooking ||
              !selectedTimeLabel
            }
            className="w-full rounded-xl bg-stone-900 px-4 py-4 text-base font-bold text-white disabled:opacity-50"
          >
            Confirm Booking
          </button>
        </form>
      </div>

      <aside className="space-y-4">
        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <h3 className="text-sm font-bold text-stone-800">Live Queue</h3>
          <p className="mt-1 text-xs text-stone-500">Real-time from Firestore</p>
          <div className="mt-3 space-y-2">
            <DataLine label="Active in Queue" value={activeQueue.length} />
            <DataLine label="Current Running" value={runningBooking?.bookingTime || "-"} />
            <DataLine
              label="Running Queue No"
              value={runningBooking?.queueNumber ? `#${runningBooking.queueNumber}` : "-"}
            />
          </div>
        </div>
      </aside>
    </section>
  );
}

function MyBookingStatusPage() {
  const { activeQueue, cancelBooking, loadingAction, myActiveBooking, myTodayBookings, runningBooking } =
    useSalon();

  const queueMetrics = useMemo(() => {
    if (!myActiveBooking) return null;
    const before = activeQueue.filter((item) => item.queueNumber < myActiveBooking.queueNumber);
    const waitMinutes = before.reduce(
      (sum, item) => sum + Number(item.serviceDurationMinutes || 20),
      0,
    );
    return {
      peopleBefore: before.length,
      waitMinutes,
    };
  }, [activeQueue, myActiveBooking]);

  return (
    <section className="grid gap-4 md:grid-cols-3">
      <div className="md:col-span-2 space-y-4">
        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <h2 className="text-xl font-bold text-stone-900">My Booking Status</h2>

          {!myActiveBooking ? (
            <p className="mt-3 text-sm text-stone-600">No active booking for today.</p>
          ) : (
            <div className="mt-3 space-y-3">
              <div className="rounded-xl border border-stone-200 bg-stone-50 p-3">
                <p className="text-sm text-stone-500">Queue Number</p>
                <p className="text-3xl font-black text-stone-900">#{myActiveBooking.queueNumber}</p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <MetricCard title="Booking Time" value={myActiveBooking.bookingTime} />
                <MetricCard
                  title="Estimated Turn"
                  value={to12HourLabel(myActiveBooking.estimatedTurnMinutes || myActiveBooking.bookingMinutes || 0)}
                />
                <MetricCard title="People Before" value={queueMetrics?.peopleBefore || 0} />
                <MetricCard title="Wait (min)" value={queueMetrics?.waitMinutes || 0} />
              </div>

              <div className="flex items-center justify-between rounded-xl border border-stone-200 px-3 py-2">
                <span className="text-sm text-stone-600">Status</span>
                <StatusBadge status={myActiveBooking.status} />
              </div>

              {myActiveBooking.status === BOOKING_STATUSES.WAITING && (
                <button
                  disabled={loadingAction}
                  onClick={() => cancelBooking(myActiveBooking.id)}
                  className="w-full rounded-xl bg-rose-600 py-3 text-sm font-bold text-white"
                >
                  Cancel Booking
                </button>
              )}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <h3 className="text-sm font-bold text-stone-900">Today History</h3>
          <div className="mt-3 space-y-2">
            {myTodayBookings.length === 0 && <p className="text-sm text-stone-600">No bookings yet.</p>}
            {myTodayBookings.map((booking) => (
              <BookingRow key={booking.id} booking={booking} />
            ))}
          </div>
        </div>
      </div>

      <aside className="space-y-4">
        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <h3 className="text-sm font-bold text-stone-800">My Turn Tracking</h3>
          <div className="mt-3 space-y-2">
            <DataLine label="Current Running" value={runningBooking?.customerName || "-"} />
            <DataLine
              label="Running Queue"
              value={runningBooking?.queueNumber ? `#${runningBooking.queueNumber}` : "-"}
            />
            <DataLine label="Your Status" value={myActiveBooking ? statusLabel(myActiveBooking.status) : "-"} />
          </div>
        </div>
      </aside>
    </section>
  );
}

function AdminDashboardPage() {
  const {
    adminUpdateBookingStatus,
    dateKey,
    runningBooking,
    setSalonOpen,
    salonStatus,
    todayBookings,
  } = useSalon();

  const waitingCount = todayBookings.filter((booking) => booking.status === BOOKING_STATUSES.WAITING).length;
  const progressCount = todayBookings.filter((booking) => booking.status === BOOKING_STATUSES.IN_PROGRESS).length;
  const completeCount = todayBookings.filter((booking) => booking.status === BOOKING_STATUSES.COMPLETED).length;

  return (
    <section className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Today" value={todayBookings.length} />
        <StatCard label="Waiting" value={waitingCount} />
        <StatCard label="In Progress" value={progressCount} />
        <StatCard label="Completed" value={completeCount} />
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-stone-900">Today's Bookings</h2>
            <p className="text-sm text-stone-500">Date: {dateKey}</p>
          </div>
          <button
            onClick={() => setSalonOpen(!salonStatus.isOpen)}
            className={`rounded-xl px-4 py-2 text-sm font-bold text-white ${
              salonStatus.isOpen ? "bg-rose-600" : "bg-emerald-600"
            }`}
          >
            {salonStatus.isOpen ? "Mark Closed" : "Mark Open"}
          </button>
        </div>

        <div className="mt-3 space-y-2">
          {todayBookings.length === 0 && <p className="text-sm text-stone-600">No bookings today.</p>}
          {todayBookings.map((booking) => (
            <div key={booking.id} className="rounded-xl border border-stone-200 p-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-bold text-stone-900">
                    #{booking.queueNumber || "-"} {booking.customerName}
                  </p>
                  <p className="text-xs text-stone-500">
                    {booking.serviceType} | {booking.bookingTime}
                  </p>
                </div>
                <StatusBadge status={booking.status} />
              </div>
              <StatusActions booking={booking} onChange={adminUpdateBookingStatus} />
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <h3 className="text-sm font-bold text-stone-800">Current Running</h3>
        <p className="mt-2 text-sm text-stone-600">
          {runningBooking
            ? `${runningBooking.customerName} (#${runningBooking.queueNumber}) at ${runningBooking.bookingTime}`
            : "No booking in progress."}
        </p>
      </div>
    </section>
  );
}

function QueueManagementPage() {
  const { activeQueue, adminUpdateBookingStatus, runningBooking } = useSalon();

  return (
    <section className="rounded-2xl bg-white p-4 shadow-sm">
      <h2 className="text-xl font-bold text-stone-900">Queue Management</h2>
      <p className="mt-1 text-sm text-stone-500">Queue sorted by booking time and updated in real-time.</p>

      <div className="mt-3 space-y-2">
        {activeQueue.length === 0 && <p className="text-sm text-stone-600">Queue is empty.</p>}
        {activeQueue.map((booking) => (
          <div key={booking.id} className="rounded-xl border border-stone-200 p-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-stone-900">
                  #{booking.queueNumber || "-"} {booking.customerName}
                </p>
                <p className="text-xs text-stone-500">
                  {booking.serviceType} | {booking.bookingTime} | {booking.serviceDurationMinutes} min
                </p>
              </div>
              <StatusBadge status={booking.status} />
            </div>

            <StatusActions booking={booking} onChange={adminUpdateBookingStatus} />

            {runningBooking?.id === booking.id && (
              <p className="mt-2 rounded-lg bg-sky-50 px-2 py-1 text-xs font-semibold text-sky-700">
                Currently running
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function SalonControlPage() {
  const {
    dateKey,
    loadingAction,
    resetDailyQueue,
    salonStatus,
    saveSalonHours,
    setSalonOpen,
  } = useSalon();
  const [openHourInput, setOpenHourInput] = useState("");
  const [closeHourInput, setCloseHourInput] = useState("");
  const openHour = openHourInput === "" ? salonStatus.openHour : Number(openHourInput);
  const closeHour = closeHourInput === "" ? salonStatus.closeHour : Number(closeHourInput);

  async function saveHours(event) {
    event.preventDefault();
    await saveSalonHours({ openHour, closeHour });
  }

  return (
    <section className="space-y-4">
      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <h2 className="text-xl font-bold text-stone-900">Salon Status Control</h2>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            onClick={() => setSalonOpen(true)}
            disabled={loadingAction}
            className={`rounded-xl py-3 text-sm font-bold text-white ${
              salonStatus.isOpen ? "bg-emerald-600" : "bg-stone-500"
            }`}
          >
            Open
          </button>
          <button
            onClick={() => setSalonOpen(false)}
            disabled={loadingAction}
            className={`rounded-xl py-3 text-sm font-bold text-white ${
              salonStatus.isOpen ? "bg-stone-500" : "bg-rose-600"
            }`}
          >
            Closed
          </button>
        </div>

        <form onSubmit={saveHours} className="mt-4 grid grid-cols-2 gap-2">
          <div>
            <label className="text-xs font-semibold text-stone-600">Open Hour</label>
            <input
              type="number"
              min={0}
              max={23}
              value={openHour}
              onChange={(e) => setOpenHourInput(e.target.value)}
              className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-2"
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-stone-600">Close Hour</label>
            <input
              type="number"
              min={1}
              max={24}
              value={closeHour}
              onChange={(e) => setCloseHourInput(e.target.value)}
              className="mt-1 w-full rounded-xl border border-stone-300 px-3 py-2"
            />
          </div>
          <button
            type="submit"
            disabled={loadingAction}
            className="col-span-2 rounded-xl bg-stone-900 px-4 py-3 text-sm font-bold text-white"
          >
            Save Working Hours
          </button>
        </form>
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <h3 className="text-sm font-bold text-stone-900">Daily Queue Reset</h3>
        <p className="mt-1 text-xs text-stone-500">
          Last reset date: {salonStatus.lastResetDate || "Not set"}
        </p>
        <button
          onClick={() => resetDailyQueue(dateKey)}
          disabled={loadingAction}
          className="mt-3 w-full rounded-xl bg-amber-600 px-4 py-3 text-sm font-bold text-white"
        >
          Reset Queue for Today
        </button>
      </div>
    </section>
  );
}

function StatusActions({ booking, onChange }) {
  return (
    <div className="mt-3 grid grid-cols-4 gap-2">
      <ActionButton
        label="Waiting"
        color="bg-amber-600"
        onClick={() => onChange(booking.id, BOOKING_STATUSES.WAITING)}
      />
      <ActionButton
        label="In Progress"
        color="bg-sky-600"
        onClick={() => onChange(booking.id, BOOKING_STATUSES.IN_PROGRESS)}
      />
      <ActionButton
        label="Completed"
        color="bg-emerald-600"
        onClick={() => onChange(booking.id, BOOKING_STATUSES.COMPLETED)}
      />
      <ActionButton
        label="Skipped"
        color="bg-rose-600"
        onClick={() => onChange(booking.id, BOOKING_STATUSES.SKIPPED)}
      />
    </div>
  );
}

function ActionButton({ label, color, onClick }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-lg px-2 py-2 text-[11px] font-bold text-white ${color}`}
    >
      {label}
    </button>
  );
}

function StatusBadge({ status }) {
  return (
    <span
      className={`rounded-lg border px-2 py-1 text-xs font-bold uppercase ${
        STATUS_STYLE[status] || STATUS_STYLE.waiting
      }`}
    >
      {statusLabel(status)}
    </span>
  );
}

function MetricCard({ title, value }) {
  return (
    <div className="rounded-xl border border-stone-200 bg-stone-50 p-3">
      <p className="text-xs text-stone-500">{title}</p>
      <p className="text-xl font-black text-stone-900">{String(value ?? "-")}</p>
    </div>
  );
}

function StatCard({ label, value }) {
  return (
    <div className="rounded-2xl bg-white p-4 shadow-sm">
      <p className="text-xs text-stone-500">{label}</p>
      <p className="text-2xl font-black text-stone-900">{value}</p>
    </div>
  );
}

function DataLine({ label, value }) {
  return (
    <div className="flex items-center justify-between rounded-lg bg-stone-100 px-3 py-2">
      <span className="text-sm text-stone-600">{label}</span>
      <span className="text-sm font-bold text-stone-900">{value}</span>
    </div>
  );
}

function BookingRow({ booking }) {
  return (
    <div className="rounded-xl border border-stone-200 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-bold text-stone-900">
          #{booking.queueNumber || "-"} {booking.serviceType}
        </p>
        <StatusBadge status={booking.status} />
      </div>
      <p className="mt-1 text-xs text-stone-500">
        {booking.bookingTime} | ETA {to12HourLabel(booking.estimatedTurnMinutes || booking.bookingMinutes || 0)}
      </p>
    </div>
  );
}
