export const sources = {
  drafts: "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&smid=37&ssid=39",
  ppfas: "https://amc.ppfas.com/downloads/factsheet/",
  addenda: "https://amc.ppfas.com/downloads/addendum/index.php",
  offers: "https://amc.ppfas.com/downloads/kim-sid-and-sai/",
  one: "https://www.360.one/asset/mutual-funds/downloads/",
  csv: "https://portal.amfiindia.com/DownloadSchemeData_Po.aspx?mf=0",
  nav: "https://portal.amfiindia.com/spages/NAVAll.txt",
};
export const hosts = new Set(Object.values(sources).map(value => new URL(value).hostname));
hosts.add("x-docket.360.one");
