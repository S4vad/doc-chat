"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

type User = {
  id: string;
  email: string;
};

export default function AppPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me")
      .then(async (response) => {
        if (response.status === 401) {
          router.replace("/login");
          return;
        }
        if (!response.ok) throw new Error("Unable to load your account.");
        const result = (await response.json()) as { user: User };
        if (active) setUser(result.user);
      })
      .catch(() => {
        if (active) setError("Unable to reach the server.");
      });
    return () => {
      active = false;
    };
  }, [router]);

  async function logout() {
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error("Unable to sign out.");
      router.replace("/login");
    } catch {
      setError("Unable to sign out. Please try again.");
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <section className="w-full max-w-lg rounded-2xl bg-white p-8 shadow-lg shadow-slate-200/70">
        <h1 className="text-2xl font-bold">Your documents</h1>
        {user ? (
          <>
            <p className="mt-3 text-slate-600">Signed in as {user.email}</p>
            {error && <p aria-live="polite" className="mt-3 text-sm text-red-700">{error}</p>}
            <button
              className="mt-6 rounded-lg bg-slate-900 px-4 py-2.5 font-semibold text-white hover:bg-slate-700"
              onClick={logout}
              type="button"
            >
              Log out
            </button>
          </>
        ) : (
          <p className="mt-3 text-slate-600">{error || "Loading your account…"}</p>
        )}
      </section>
    </main>
  );
}
