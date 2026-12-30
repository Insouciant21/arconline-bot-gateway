// SVG icon registrations for the rounded variant.
// Only register icons actively referenced by the UI to minimize initial JS parse & bundle size.

import "@m3e/icons/rounded/add";
import "@m3e/icons/rounded/add_link";
import "@m3e/icons/rounded/alt_route";
import "@m3e/icons/rounded/arrow_forward";
import "@m3e/icons/rounded/check_circle";
import "@m3e/icons/rounded/chevron_right";
import "@m3e/icons/rounded/content_copy";
import "@m3e/icons/rounded/contrast";
import "@m3e/icons/rounded/dark_mode";
import "@m3e/icons/rounded/dashboard";
import "@m3e/icons/rounded/delete";
import "@m3e/icons/rounded/dns";
import "@m3e/icons/rounded/done_all";
import "@m3e/icons/rounded/edit";
import "@m3e/icons/rounded/error";
import "@m3e/icons/rounded/fit_screen";
import "@m3e/icons/rounded/forum";
import "@m3e/icons/rounded/grid_view";
import "@m3e/icons/rounded/group";
import "@m3e/icons/rounded/hub";
import "@m3e/icons/rounded/info";
import "@m3e/icons/rounded/key";
import "@m3e/icons/rounded/keyboard_arrow_down";
import "@m3e/icons/rounded/light_mode";
import "@m3e/icons/rounded/link";
import "@m3e/icons/rounded/link_off";
import "@m3e/icons/rounded/logout";
import "@m3e/icons/rounded/menu";
import "@m3e/icons/rounded/menu_open";
import "@m3e/icons/rounded/more_vert";
import "@m3e/icons/rounded/notifications_active";
import "@m3e/icons/rounded/person";
import "@m3e/icons/rounded/public";
import "@m3e/icons/rounded/restart_alt";
import "@m3e/icons/rounded/search";
import "@m3e/icons/rounded/security";
import "@m3e/icons/rounded/send";
import "@m3e/icons/rounded/shield";
import "@m3e/icons/rounded/smart_toy";
import "@m3e/icons/rounded/speed";
import "@m3e/icons/rounded/stars";
import "@m3e/icons/rounded/sync";
import "@m3e/icons/rounded/terminal";
import "@m3e/icons/rounded/touch_app";
import "@m3e/icons/rounded/tune";
import "@m3e/icons/rounded/view_list";
import "@m3e/icons/rounded/vpn_key";
import "@m3e/icons/rounded/warning";
import "@m3e/icons/rounded/zoom_in";
import "@m3e/icons/rounded/zoom_out";
import { registerIcon } from "@m3e/web/icon";

// Brand paths from Material Design Icons 5.9.55 (qqchat and telegram).
const qqIcon = {
  viewBox: "0 0 24 24",
  path: `M3.18,13.54C3.76,12.16 4.57,11.14 5.17,10.92C5.16,10.12 5.31,9.62 5.56,9.22
    C5.56,9.19 5.5,8.86 5.72,8.45C5.87,4.85 8.21,2 12,2C15.79,2 18.13,4.85 18.28,8.45
    C18.5,8.86 18.44,9.19 18.44,9.22C18.69,9.62 18.84,10.12 18.83,10.92C19.43,11.14 20.24,12.16 20.82,13.55
    C21.57,15.31 21.69,17 21.09,17.3C20.68,17.5 20.03,17 19.42,16.12C19.18,17.1 18.58,18 17.73,18.71
    C18.63,19.04 19.21,19.58 19.21,20.19C19.21,21.19 17.63,22 15.69,22C13.93,22 12.5,21.34 12.21,20.5
    H11.79C11.5,21.34 10.07,22 8.31,22C6.37,22 4.79,21.19 4.79,20.19C4.79,19.58 5.37,19.04 6.27,18.71
    C5.42,18 4.82,17.1 4.58,16.12C3.97,17 3.32,17.5 2.91,17.3C2.31,17 2.43,15.31 3.18,13.54Z`,
};
const telegramIcon = {
  viewBox: "0 0 24 24",
  path: `M9.78,18.65L10.06,14.42L17.74,7.5C18.08,7.19 17.67,7.04 17.22,7.31L7.74,13.3L3.64,12
    C2.76,11.75 2.75,11.14 3.84,10.7L19.81,4.54C20.54,4.21 21.24,4.72 20.96,5.84L18.24,18.65
    C18.05,19.56 17.5,19.78 16.74,19.36L12.6,16.3L10.61,18.23C10.38,18.46 10.19,18.65 9.78,18.65Z`,
};

registerIcon("qq", "rounded", { outlined: qqIcon, filled: qqIcon });
registerIcon("telegram", "rounded", { outlined: telegramIcon, filled: telegramIcon });
