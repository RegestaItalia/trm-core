import { ActionLogOutputLine } from "./struct/ActionLog";

/** /ATRM/LOG_OUT row of a line of the full output of an action: same shape for RFC and REST. */
export function actionLogOutputRow(line: ActionLogOutputLine) {
    return {
        line_type: line.lineType,
        logged_at: line.loggedAt,
        debug: line.debug ? 'X' : '',
        cont: line.cont ? 'X' : '',
        text: line.text
    };
}
