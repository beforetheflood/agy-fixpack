// Force English CLI text in tests so assertions do not depend on the OS locale (e.g. zh-CN Windows).
process.env.AGY_FIXPACK_LANG = "en";
// Never edit the real Windows user PATH (HKCU\\Environment) from tests; tests inject a fake registry runner instead.
process.env.AGY_FIXPACK_NO_PATH_EDIT = "1";
