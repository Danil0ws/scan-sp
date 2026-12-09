/* Configuração do Scan SP (estático).
 *
 * REALTIME_PROXY_URL: URL de um proxy no servidor (ex.: Vercel Function)
 * que autentica no Olho Vivo da SPTrans e devolve posição/previsão.
 * Deixe null nesta versão estática: sem proxy, o app usa só horários
 * estimados e deixa isso claro na tela.
 *
 * O token da SPTrans NUNCA vai no frontend, nem neste arquivo.
 * Ele fica só no servidor (variável de ambiente da function).
 */
window.SCAN_SP_CONFIG = {
  REALTIME_PROXY_URL: null,
  DATA_BASE: "data/"
};
