{
  const $ = (id) => document.getElementById(id);
  const rupees = (n) => "₹" + Number(n).toLocaleString("en-IN");
  // Prices below match data/tests.json. Once the live catalogue loads they are replaced.
  const parts = {
    "fever": [
      "Fever",
      [
        [
          "KT0218",
          "Dengue NS1",
          700
        ],
        [
          "KT0414",
          "Malaria profile",
          600
        ],
        [
          "KT0682",
          "Widal (typhoid)",
          200
        ]
      ]
    ],
    "thyroid": [
      "Thyroid",
      [
        [
          "KT0592",
          "Thyroid profile",
          700
        ],
        [
          "KT0269",
          "Free thyroid profile",
          1000
        ]
      ]
    ],
    "heart": [
      "Heart",
      [
        [
          "KT0404",
          "Lipid profile",
          600
        ],
        [
          "KT0334",
          "hs-CRP",
          1000
        ]
      ]
    ],
    "liver": [
      "Liver",
      [
        [
          "KT0407",
          "Liver function test",
          800
        ]
      ]
    ],
    "sugar": [
      "Diabetes",
      [
        [
          "KT0127",
          "Fasting sugar",
          100
        ],
        [
          "KT0126",
          "Sugar after food",
          100
        ],
        [
          "KT0299",
          "HbA1c",
          700
        ]
      ]
    ],
    "kidney": [
      "Kidneys",
      [
        [
          "KT0392",
          "Kidney function test",
          900
        ],
        [
          "KT0660",
          "Urine routine",
          100
        ]
      ]
    ],
    "blood": [
      "Blood",
      [
        [
          "KT0157",
          "CBC",
          400
        ],
        [
          "KT0525",
          "Serum iron",
          200
        ],
        [
          "KT0680",
          "Vitamin B12",
          1000
        ]
      ]
    ],
    "bone": [
      "Bones",
      [
        [
          "KT0675",
          "Vitamin D",
          1200
        ],
        [
          "KT0151",
          "Calcium",
          150
        ]
      ]
    ]
  };
  const arrow = document.querySelector(".go").outerHTML;
  const live = {};

  function show(part) {
    const [name, tests] = parts[part];
    document.querySelectorAll("[data-part]").forEach((el) => {
      const on = el.dataset.part === part;
      if (el.tagName === "BUTTON") el.setAttribute("aria-pressed", on);
      else el.classList.toggle("on", on);
    });
    $("partName").textContent = name;
    $("partTests").innerHTML = tests.map(([code, label, price]) =>
      `<li><a href="booking.html?test=${code}">${label}<span class="price" data-code="${code}">${rupees(live[code] ?? price)}</span>${arrow}</a></li>`).join("");
  }
  document.querySelectorAll("[data-part]").forEach((el) => el.addEventListener("click", () => show(el.dataset.part)));

  // The catalogue is only fetched when someone uses the search box.
  let catalogue;
  const load = () => catalogue ??= import("./firebase-service.js")
    .then((m) => m.loadAvailableTestSummaries()).then((r) => r.tests)
    .catch(() => fetch("data/tests.json").then((r) => r.json()).then((d) => d.tests || d))
    .then((tests) => {
      tests.forEach((t) => { live[t.testCode] = t.price; });
      document.querySelectorAll("[data-code]").forEach((el) => {
        if (live[el.dataset.code] > 0) el.textContent = rupees(live[el.dataset.code]);
      });
      return tests;
    })
    .catch(() => { catalogue = undefined; return []; });

  const alias = { sugar: "blood sugar", diabetes: "blood sugar", lft: "liver function", kidney: "kft", cholesterol: "lipid", typhoid: "widal" };
  async function search() {
    const typed = $("search").value.trim().toLowerCase();
    if (typed.length < 2) { $("hits").hidden = true; return; }
    const tests = await load();
    if (typed !== $("search").value.trim().toLowerCase()) return;
    const q = alias[typed] || typed;
    const rank = (t) => { const n = t.name.toLowerCase(); return n === q ? 0 : n.startsWith(q) ? 1 : n.split(/\W+/).some((w) => w.startsWith(q)) ? 2 : n.includes(q) ? 3 : 9; };
    const found = tests.map((t) => [rank(t), t]).filter(([r]) => r < 9).sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length).slice(0, 6);
    $("hits").replaceChildren(...(found.length ? found : [[0, null]]).map(([, t]) => {
      const li = document.createElement("li");
      const row = document.createElement(t ? "a" : "span");
      row.textContent = t ? t.name : "No match. Send your prescription on WhatsApp and we will help.";
      if (t) {
        row.href = "booking.html?test=" + encodeURIComponent(t.testCode);
        if (t.price > 0) { const b = document.createElement("b"); b.textContent = rupees(t.price); row.append(b); }
      }
      li.append(row);
      return li;
    }));
    $("hits").hidden = false;
  }
  $("search").addEventListener("focus", load, { once: true });
  $("search").addEventListener("input", search);
  document.addEventListener("click", (e) => { if (!e.target.closest(".search")) $("hits").hidden = true; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("hits").hidden = true; });
}
