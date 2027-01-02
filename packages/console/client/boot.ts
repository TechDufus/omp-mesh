// Loaded as a classic script before the page is painted: it must stay without imports and exports.
try {
	const chosen = localStorage.getItem("omp-mesh-theme");
	if (chosen === "light" || chosen === "dark") document.documentElement.dataset.theme = chosen;
} catch {}
