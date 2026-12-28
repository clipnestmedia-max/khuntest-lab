{
  // Contact form: opens WhatsApp with the message filled in.
  document.getElementById("contactForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = (id) => document.getElementById(id).value.trim();
    const text = [`Hello KHUNTEST LABS, I am ${val("name")}.`, val("message"), val("phone") && `My phone: ${val("phone")}`].filter(Boolean).join("\n");
    location.href = "https://wa.me/919234277007?text=" + encodeURIComponent(text);
  });

  // Home collection: carry the chosen slot into the booking form through its saved draft.
  document.querySelectorAll("[data-slot]").forEach((a) => a.addEventListener("click", () => {
    const key = "khuntest_online_booking_draft";
    try {
      const draft = JSON.parse(localStorage.getItem(key) || "{}");
      draft.data = { ...draft.data, time: a.dataset.slot, bookingType: "Home Collection" };
      localStorage.setItem(key, JSON.stringify(draft));
    } catch {}
  }));
}
