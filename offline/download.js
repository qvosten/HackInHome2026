const download = byId("export");
download.href = "#";
download.addEventListener("click", (event) => {
  event.preventDefault();
  run(async () => {
    const result = await api("export");
    const content = JSON.stringify(result, null, 2) + "\n";
    const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "reserve-result.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  });
});
