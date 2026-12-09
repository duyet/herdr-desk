// No test talks to the owner's rex server: a test that needs a host passes a
// fake one, and anything that reaches for the real CLI finds no binary.
process.env.REX_BIN = '/nonexistent/rex'
