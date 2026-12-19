
var commands = [];

function cmd(info, func) {
    var data = info;

    // Log command execution
    data.function = function (...args) {
        const commandName = data.pattern || data.name || "Unknown";

        console.log(
            `[${new Date().toISOString()}] [COMMAND USED] ${commandName}`
        );

        return func.apply(this, args);
    };

    if (!data.dontAddCommandList) data.dontAddCommandList = false;
    if (!info.desc) info.desc = '';
    if (!data.fromMe) data.fromMe = false;
    if (!info.category) data.category = 'misc';
    if (!info.filename) data.filename = "Not Provided";

    commands.push(data);

    return data;
}

module.exports = {
    cmd,
    AddCommand: cmd,
    Function: cmd,
    Module: cmd,
    commands,
};
