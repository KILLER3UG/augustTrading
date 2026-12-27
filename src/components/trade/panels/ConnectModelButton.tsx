import React from 'react';
import { openSettingsSection } from '../../../utils/askDesk';
import { Button } from '../../ui/Button';

/** Shown in place of the model picker while no model is connected. */
const ConnectModelButton: React.FC = () => (
    <Button
        variant="primary"
        size="md"
        data-testid="composer-connect-model"
        onClick={() => openSettingsSection('models')}
        className="shrink-0 whitespace-nowrap"
    >
        Connect a model
    </Button>
);

export default ConnectModelButton;
