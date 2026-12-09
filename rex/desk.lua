-- herdr-desk actions for rex.
--
-- `bin/desk rex-install` loads this from init.lua:
--   dofile("<root>/rex/desk.lua").setup({ root = "<root>" })
--
-- Every action runs bin/desk. The daemon's lifecycle (one daemon, in the
-- "desk" session, guarded by its pid file) lives in bin/desk, so these stay
-- thin and the same commands work from a shell.

local M = {}

local SHELL = "com.superlogical.terminal.shell"

function M.setup(opts)
  local root = assert(opts and opts.root, "herdr-desk: setup needs { root = <checkout> }")
  local desk = root .. "/bin/desk"

  local function argv(args)
    local out = { desk }
    for _, a in ipairs(args) do table.insert(out, a) end
    return out
  end

  -- Run bin/desk and return what it printed; a failure fails the action.
  local function run(args)
    local r, err = rex.exec(argv(args), { cwd = root, timeout = 60 })
    if r == nil then error(err, 0) end
    if not r.ok then
      error(r.stderr ~= "" and r.stderr or r.stdout, 0)
    end
    return { output = r.stdout }
  end

  -- Open a window whose terminal runs bin/desk and stays open to be read.
  local function show(label, args)
    local w, err = rex.session.new_window({
      window_label = "desk " .. label,
      layout = rex.layout.block({
        flavor = SHELL,
        options = { command = argv(args), cwd = root, exit = { on_completion = false } },
      }),
    })
    if err ~= nil then error(err, 0) end
    return { window_id = w.window_id }
  end

  rex.action({
    name = "desk_start",
    title = "Desk: Start Daemon",
    category = "Desk",
    description = "Start the herdr-desk daemon in the desk session, unless one already runs.",
    run = function() return run({ "start" }) end,
  })
  rex.action({
    name = "desk_stop",
    title = "Desk: Stop Daemon",
    category = "Desk",
    description = "Stop the herdr-desk daemon.",
    run = function() return run({ "stop" }) end,
  })
  rex.action({
    name = "desk_status",
    title = "Desk: Status",
    category = "Desk",
    description = "Every job on this machine: schedule, last run, next run.",
    run = function() return show("status", { "status" }) end,
  })
  rex.action({
    name = "desk_hub",
    title = "Desk: Hub",
    category = "Desk",
    description = "What every job on this machine is doing right now.",
    run = function() return show("hub", { "hub" }) end,
  })
  rex.action({
    name = "desk_agenda",
    title = "Desk: Agenda",
    category = "Desk",
    description = "The jobs due in the next days.",
    run = function() return show("agenda", { "agenda" }) end,
  })
end

return M
