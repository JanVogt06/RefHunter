const Ui = (() => {
  const API = '/api/';

  class ApiError extends Error {}

  /**
   * Calls the RefHunter service.
   *
   * @param {string} path Path below /api/.
   * @param {{method: string, body: Object}} [options] Method and JSON body.
   * @returns {Promise<Object>} Parsed response.
   */
  async function api(path, options) {
    const { method = 'GET', body } = options || {};
    let response;
    try {
      response = await fetch(API + path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new ApiError('offline');
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      throw new ApiError('offline');
    }
    if (!response.ok) {
      throw new ApiError((payload && payload.error) || `Status ${response.status}`);
    }
    return payload;
  }

  /**
   * Creates an element with a class and optional text.
   *
   * @param {string} tag Tag name.
   * @param {string} [className] Class attribute.
   * @param {string} [text] Text content.
   * @returns {HTMLElement} The element.
   */
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  /**
   * Creates an icon that refers to the sprite in the page.
   *
   * @param {string} name Icon name without the i- prefix.
   * @returns {SVGElement} The icon.
   */
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  /**
   * Creates a button with an icon and a label.
   *
   * @param {string} className Class attribute.
   * @param {string} iconName Icon name.
   * @param {string} label Visible label, or the accessible name of an icon-only button.
   * @param {boolean} [iconOnly] Whether the label is hidden.
   * @returns {HTMLButtonElement} The button.
   */
  function button(className, iconName, label, iconOnly) {
    const node = element('button', className);
    node.type = 'button';
    node.appendChild(icon(iconName));
    if (iconOnly) {
      node.setAttribute('aria-label', label);
      node.title = label;
    } else {
      node.appendChild(element('span', '', label));
    }
    return node;
  }

  /**
   * Shows or clears an alert box.
   *
   * @param {HTMLElement} box The alert element.
   * @param {string} [message] Text to show, empty to hide the alert.
   * @param {string} [hint] Additional line, may contain markup.
   */
  function setAlert(box, message, hint) {
    box.hidden = !message;
    box.innerHTML = '';
    if (!message) {
      return;
    }
    box.appendChild(icon('alert'));
    const body = element('div');
    body.appendChild(element('strong', '', message));
    if (hint) {
      const line = element('span');
      line.innerHTML = hint;
      body.appendChild(line);
    }
    box.appendChild(body);
  }

  return {
    api, element, icon, button, setAlert,
  };
})();
